# Design a video conferencing system

> Tier: Arch 50 · Difficulty: hard · Concepts: [real-time delivery](../../concepts/08-specialised/realtime-delivery.md), [network protocols](../../concepts/01-foundations/network-protocols.md), [load balancing](../../concepts/04-performance/load-balancing.md), [multi-region](../../concepts/08-specialised/multi-region.md), [client-server vs peer-to-peer](../../concepts/01-foundations/client-server-vs-p2p.md)

**In one line:** build Zoom or Google Meet: people join a meeting from browsers and phones on any network, see and hear each other with under 300 ms delay, and the system scales from two people to thousands while staying cheap to run.

<!-- anim: vc-topology -->

## 1. Clarify requirements

**Functional**

- Create and join meetings (link, password, waiting room); audio, video, screen sharing, chat.
- Up to 100 interactive participants; larger webinars with many viewers.
- Mute, active-speaker detection, gallery and speaker layouts.
- Optional: recording, live captions, dial-in by phone.

**Non-functional**

- Mouth-to-ear latency under 300 ms (beyond about 400 ms conversation breaks down).
- Works behind NATs and corporate firewalls, on lossy mobile networks.
- 10M concurrent participants at peak worldwide.
- Media is encrypted in transit; optionally end-to-end.

**Out of scope:** codec internals, calendar integration, the full chat system.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Concurrent participants | 10M | About 2M meetings of 5 on average |
| Upload per participant | Simulcast 3 layers | About 2 Mbit/s |
| SFU ingress | 10M × 2 Mbit/s | 20 Tbit/s across the fleet |
| SFU egress | Each receives about 4 streams at mixed qualities | About 30 to 40 Tbit/s |
| SFU servers | 10 Gbit/s each, 60% target | About 6,000 servers in many regions |

Media bandwidth dominates everything; signalling is tiny by comparison.

## 3. API design

```text
POST /v1/meetings                  {title, start, settings} -> {meeting_id, join_url}
POST /v1/meetings/{id}/join        {display_name, token}   -> {room_token, signalling_url, ice_servers}

# Signalling (WebSocket), JSON messages
-> join {room_token}
<- room_state {participants, sfu_endpoint}
-> offer {sdp}            <- answer {sdp}
-> ice_candidate {...}    <- ice_candidate {...}
-> mute {kind: audio}     <- participant_update {...}
-> subscribe {participant, layer: "720p" | "180p"}
```

Media itself does not go through these APIs: it flows over SRTP/UDP between the client and its media server.

## 4. Data model

```mermaid
erDiagram
    MEETING {
        string meeting_id PK
        string host_id
        json settings
        timestamp scheduled_at
    }
    ROOM_SESSION {
        string room_id PK
        string meeting_id FK
        string region
        string sfu_ids "media servers hosting this room"
        timestamp started_at
    }
    PARTICIPANT {
        string room_id PK
        string participant_id PK
        string user_id
        string sfu_id
        json tracks "audio, video layers, screen"
        string state "joining, connected, left"
    }
    MEETING ||--o{ ROOM_SESSION : runs_as
    ROOM_SESSION ||--o{ PARTICIPANT : has
```

Meetings are durable records; live room state is soft state held by the signalling and media servers (in memory, mirrored to a fast store so another server can take over).

## 5. High-level design

```mermaid
flowchart TB
    U[Browsers and apps]:::client --> API[Meeting API]:::svc
    U --> SIG[Signalling servers<br/>WebSocket, room state]:::svc
    SIG --> RS[(Room state cache)]:::cache
    SIG --> ALLOC[SFU allocator<br/>region, load, room affinity]:::svc
    U -.STUN, TURN relay.-> TURN[TURN servers]:::edge
    U ==>|SRTP over UDP| SFU1[SFU in Mumbai]:::edge
    SFU1 <==>|cascade| SFU2[SFU in Frankfurt]:::edge
    SFU2 ==> U2[Participants in Europe]:::client
    SFU1 -.optional.-> REC[Recording and captions workers]:::svc
    REC --> OBJ[(Object storage)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: vc-flow -->

### Join

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Signalling
    participant A as SFU allocator
    participant M as SFU
    C->>S: join room with token
    S->>A: which SFU for this room near this user
    A-->>S: SFU in Mumbai
    S-->>C: room state, SFU address, ICE servers
    C->>M: ICE connectivity checks, DTLS handshake
    C->>M: publish audio and video (3 layers)
    M-->>C: forward subscribed streams
```

1. The client gets a room token from the meeting API and connects to signalling.
2. The allocator picks an SFU near the participant (and preferably the room's existing SFU); far-away participants connect to their nearest SFU, which cascades with the others.
3. The client and SFU exchange SDP and ICE candidates, establish an encrypted UDP media path (TURN relay if UDP is blocked), and the client publishes simulcast layers.
4. The SFU forwards to each receiver the right layer per stream according to layout and bandwidth; audio levels drive active-speaker switching.
5. Failure path: if an SFU dies, clients detect the media timeout and signalling moves the room to another SFU; clients re-establish within a couple of seconds. Network trouble is handled by layer switching, retransmission and audio priority.

## 6. Deep dives

### Deep dive 1: topology choice

- **Mesh** for one-to-one calls (or very small groups): lowest latency, no media server cost.
- **SFU** for groups: each client uploads once, the server forwards without decoding; simulcast or SVC lets it pick quality per receiver.
- **MCU** for legacy devices and phone dial-in: the server decodes and mixes; expensive.
- Large webinars: SFUs forward to a tree of edge SFUs or switch viewers to low-latency HLS streaming.

### Deep dive 2: networks and latency

<!-- anim: rt-compare -->

- UDP, not TCP: a late packet is worthless, so retransmitting everything (TCP) causes stalls; RTP with selective NACK, forward error correction for audio, and jitter buffers is the norm.
- NAT traversal: STUN to discover public addresses, ICE to try candidate paths, TURN to relay as a last resort (about 10 to 20% of users, often on TCP or TLS 443 in corporate networks).
- Congestion control (Google congestion control, transport-wide feedback) estimates bandwidth; the sender or SFU adapts layers.
- Geography: put SFUs close to users and cascade between regions over a private backbone.

### Deep dive 3: scaling and operating the media fleet

<!-- anim: lb-sim -->

- Allocation is the load balancer: by region, by current bitrate and CPU, with room affinity so most of a meeting shares one SFU.
- Rooms bigger than one server span several SFUs connected in a cascade.
- Recording: a headless participant subscribes to streams and composes a file, or the SFU writes raw tracks for later mixing.
- End-to-end encryption: clients encrypt frames with keys the server never sees (insertable streams); the SFU still forwards because it only needs headers. Server-side features like recording then need participant consent and keys.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Two browsers]:::client <--> B1[Peer to peer + one TURN]:::edge
    end
    subgraph X100[100x]
      C2[Clients]:::client --> S2[Signalling + allocator]:::svc
      C2 ==> E2[SFU fleet in many regions, cascading]:::edge
      E2 --> R2[Recording and captions]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Client upload | Mesh beyond 4 people | SFU |
| SFU bandwidth | Big rooms with HD | Simulcast, layer selection, cascading |
| Firewalls | Corporate networks | TURN over TLS 443 |
| Global meetings | Participants far apart | Regional SFUs, backbone cascades |
| Monday 9 AM peak | Synchronised starts | Pre-scaled capacity, fast allocation |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| SFU with simulcast | MCU mixing | Far cheaper, lower latency |
| UDP media with NACK and FEC | TCP | Latency over completeness |
| Regional SFUs with cascading | One SFU per meeting anywhere | Latency for distributed participants |
| Audio priority over video | Equal treatment | Conversation survives on audio |
| Soft room state | Durable writes per event | Speed; rooms are transient |

## 9. Senior signals

- Separates signalling (small, TCP) from media (huge, UDP) and scales them differently.
- Compares mesh, SFU and MCU with numbers.
- Explains NAT traversal and why TURN is needed.
- Handles bad networks: layers, congestion control, audio priority.
- Places media servers geographically and cascades rooms.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify meeting sizes, latency, features |
| 5 to 10 | Estimate bandwidth and SFU count |
| 10 to 15 | APIs: meeting, join, signalling messages |
| 15 to 25 | Topology choice and media architecture |
| 25 to 33 | Network: UDP, STUN/TURN, congestion, adaptation |
| 33 to 40 | Allocation, cascading, failover |
| 40 to 45 | Recording, encryption, trade-offs |

**Common mistakes:** sending media through the app servers; TCP for media; ignoring NAT and firewalls; mesh for large calls.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Video calls | Plus sizes | Plus latency budget, networks, scale |
| Estimation | None | Bandwidth per user | Fleet bandwidth and server count |
| Topology | One server relays all | SFU | Mesh vs SFU vs MCU with reasons |
| Transport | Ignored | WebRTC named | UDP, NACK, FEC, jitter buffers, congestion control |
| Connectivity | Ignored | STUN | ICE, TURN, firewall fallbacks |
| Scaling | Ignored | More servers | Allocation, room affinity, regional cascades |
| Extras | Ignored | Recording | Recording, E2EE trade-offs, webinars |

## 12. Concepts used

- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Network protocols](../../concepts/01-foundations/network-protocols.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)
- [Client-server vs peer-to-peer](../../concepts/01-foundations/client-server-vs-p2p.md)

## References

- W3C, "WebRTC: Real-Time Communication in Browsers". https://www.w3.org/TR/webrtc/
- IETF, RFC 8445 "Interactive Connectivity Establishment (ICE)". https://datatracker.ietf.org/doc/html/rfc8445
- Grozev, "Last N: Relevance-Based Selectivity for Forwarding Video in Multimedia Conferences", NOSSDAV 2015. https://dl.acm.org/doi/10.1145/2736084.2736094
- Jitsi documentation, "Architecture". https://jitsi.github.io/handbook/docs/architecture
