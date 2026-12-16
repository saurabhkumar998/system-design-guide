# Design a live streaming platform

> Tier: Arch 75 · Difficulty: hard · Concepts: [CDN](../../concepts/04-performance/cdn.md), [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [network protocols](../../concepts/01-foundations/network-protocols.md), [load balancing](../../concepts/04-performance/load-balancing.md), [multi-region](../../concepts/08-specialised/multi-region.md)

**In one line:** let creators broadcast live video that millions can watch with a few seconds of delay, with adaptive quality, chat alongside, and recordings available afterwards.

<!-- anim: ls-latency -->

## 1. Clarify requirements

**Functional**

- Broadcasters push a live stream (from OBS, a phone app, or a studio encoder).
- Viewers watch with adaptive quality on web, mobile and TV.
- Low-latency mode for interactive streams; standard mode for maximum scale.
- Live chat (see [live comments](live-comments.md)), viewer counts.
- Record the stream for replay (VOD) and allow rewind during the live event (DVR window).

**Non-functional**

- 100K concurrent live channels; the biggest event has 10M concurrent viewers.
- Glass-to-glass delay of 2 to 5 seconds in low-latency mode, under 30 seconds in standard mode.
- Rebuffering under 0.5% of watch time.
- A stream must survive a single server or ingest failure.

**Out of scope:** video on demand transcoding (see [video transcoding](video-transcoding.md)), monetisation.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Ingest | 100K channels × 6 Mbit/s | 600 Gbit/s inbound |
| Transcoding | 100K channels × 4 renditions in real time | Tens of thousands of GPU or CPU encoders (often only top channels get full ladders) |
| Egress | 30M total viewers × 3 Mbit/s average | 90 Tbit/s at peak, only possible through CDNs |
| Biggest event | 10M viewers × 4 Mbit/s | 40 Tbit/s for one stream, spread over many CDN edges |
| Segment requests | 30M viewers, one request per 2 s segment | 15M requests per second at the edges |
| Recording | 100K channels × 6 Mbit/s | About 6.5 PB a day if all recorded |

<!-- anim: rt-calc -->

## 3. API design

```text
Broadcaster:
POST /channels/{id}/stream-key/rotate          -> {ingest_urls: [primary, backup], key}
rtmp(s)://ingest.example.com/live/{key}        (or SRT for unreliable networks)
Viewer:
GET  /channels/{id}/live                       -> {state, playback_url (master playlist), latency_mode}
GET  https://cdn.example.com/live/{stream}/master.m3u8
GET  .../720p/playlist.m3u8 , .../720p/seg_10442.m4s     (or partial segments in LL-HLS)
Events: stream.started, stream.ended, stream.health {bitrate, dropped_frames}
```

## 4. Data model

```mermaid
erDiagram
    CHANNEL {
        string channel_id PK
        string owner_id
        string stream_key_hash
        string latency_mode
    }
    LIVE_SESSION {
        string session_id PK
        string channel_id FK
        string ingest_pop
        string transcoder_id
        timestamp started_at
        string state "live, reconnecting, ended"
    }
    RENDITION {
        string session_id FK
        string name PK "1080p60, 720p, 480p, audio"
        int bitrate
        string playlist_key
    }
    RECORDING {
        string session_id PK
        string vod_asset_id
        string status
    }
    CHANNEL ||--o{ LIVE_SESSION : has
    LIVE_SESSION ||--o{ RENDITION : produces
    LIVE_SESSION ||--o| RECORDING : "saved as"
```

## 5. High-level design

```mermaid
flowchart TB
    B[Broadcaster encoder]:::client --> IN[Ingest PoPs<br/>RTMP and SRT, auth by stream key]:::edge
    IN --> BB[Private backbone]:::edge
    BB --> TX[Live transcoders<br/>ABR ladder, real time]:::svc
    TX --> PK[Packager<br/>HLS and DASH, LL parts]:::svc
    PK --> OR[(Origin + shield<br/>recent segments in memory)]:::cache
    OR --> CDN[CDN edges worldwide]:::cache
    CDN --> V[Viewers]:::client
    PK --> REC[(Recording storage)]:::db
    REC --> VOD[VOD pipeline]:::svc
    CTL[Control plane<br/>sessions, placement, health]:::svc --> IN
    CTL --> TX
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ls-flow -->

### A viewer joins

```mermaid
sequenceDiagram
    participant V as Viewer
    participant A as Channel API
    participant E as CDN edge
    participant S as Origin shield
    participant O as Origin
    V->>A: open channel 77
    A-->>V: playback URL, low latency mode
    V->>E: master playlist
    E->>S: miss
    S->>O: fetch (coalesced with other edges)
    O-->>V: playlist via shield and edge
    V->>E: latest segments of 480p (start low)
    V->>E: switch to 1080p as bandwidth allows
```

1. The broadcaster connects to the nearest ingest PoP with a stream key; the control plane assigns a transcoder close to the ingest.
2. The transcoder produces renditions with aligned keyframes; the packager cuts segments (and partial segments for low latency) and updates playlists.
3. Segments flow to the origin and through a shield layer to CDN edges; requests for the same new segment are coalesced at each layer.
4. Players fetch playlists and segments, start at a low rendition and adapt; low-latency players use blocking playlist requests to get new parts the moment they exist.
5. Failure path: if the broadcaster's connection drops, the transcoder emits a "reconnecting" slate; if a transcoder dies, the control plane restarts the session on another one (or switches to a hot standby fed by a backup ingest) and players continue from the next segment.

## 6. Deep dives

### Deep dive 1: latency vs scale

- Delay comes mostly from buffering: segment duration × segments the player keeps. Classic HLS with 6-second segments and a 3-segment buffer means 20 to 30 seconds.
- Low-latency HLS and CMAF chunked delivery publish small parts (for example 200 ms to 1 s) as they are encoded and let players fetch them immediately, giving 2 to 5 seconds while still using HTTP caches.
- WebRTC delivery reaches under a second but needs stateful media servers for every viewer, so it is used for interactive streams with fewer viewers.

### Deep dive 2: scaling a giant event

<!-- anim: cdn-hit -->

- All viewers request the same few segments at the same moment. Multi-tier caching (edge → regional → shield → origin) with request coalescing means the origin serves each segment only a handful of times.
- Use several CDNs for the biggest events, steering viewers by real-time performance; pre-provision capacity with the CDNs ahead of time.
- Keep playlists tiny and cache them for a fraction of a segment; segments are immutable and cached for long.

### Deep dive 3: reliability of the live path

<!-- anim: mr-failover -->

- Redundant ingest: big broadcasts send two streams (primary and backup) to different PoPs; the packager can switch between them on aligned segment boundaries.
- Transcoders are stateless per session apart from a few seconds of buffer, so a session can move to another machine quickly.
- Health signals (incoming bitrate, dropped frames, keyframe interval) are shown to the broadcaster and drive automatic actions.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      B1[Broadcaster]:::client --> S1[One media server<br/>ingest + serve]:::svc --> V1[Viewers]:::client
    end
    subgraph X100[100x]
      B2[Broadcasters]:::client --> I2[Ingest PoPs]:::edge --> T2[Transcoder fleet]:::svc
      T2 --> O2[(Origin + shield)]:::cache --> C2[Multiple CDNs]:::cache --> V2[Millions of viewers]:::client
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Origin egress | Big events | Shield tier, coalescing, multi-CDN |
| Transcoding cost | 100K channels | Full ladder only for popular channels; source-only for small ones |
| Latency | Classic segmenting | LL-HLS parts, shorter segments, smaller buffers |
| Ingest failures | Bad broadcaster networks | SRT, backup ingest, reconnect handling |
| Recording storage | Everything recorded | Retention policies, transcode recordings to VOD profile |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| HTTP segment delivery via CDNs | WebRTC for everyone | Scales to millions cheaply |
| Low-latency HLS for interactive-ish streams | Classic HLS only | 2 to 5 s delay at CDN scale |
| Transcode near ingest | Central transcoding | Less backbone traffic, lower delay |
| Ladder depends on popularity | Full ladder for all | Cost |
| Redundant ingest for big events | Single path | The live moment can't be repeated |

## 9. Senior signals

- Breaks latency into its parts and knows buffering dominates.
- Chooses delivery protocols by interactivity vs scale.
- Uses multi-tier caching with coalescing for giant events.
- Plans for broadcaster network failures and transcoder failover.
- Talks about cost (ladders by popularity).
- Connects recording to the VOD pipeline.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify scale, latency target, recording |
| 5 to 10 | Estimate ingest, transcode, egress |
| 10 to 15 | API and session model |
| 15 to 25 | Pipeline: ingest, transcode, package, origin, CDN |
| 25 to 32 | Latency choices |
| 32 to 40 | Giant events and failures |
| 40 to 45 | Cost and trade-offs |

**Common mistakes:** serving viewers from the media server directly; ignoring the latency cost of buffers; no plan for a single 10M-viewer stream; transcoding everything at full ladder.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Stream video | Plus ABR | Plus latency modes, DVR, recording |
| Estimation | None | Viewers | Ingest, transcode, egress, request rates |
| Pipeline | One server | Ingest + CDN | Ingest, transcode, package, shield, CDN |
| Latency | Ignored | Shorter segments | Breakdown, LL-HLS, WebRTC trade-off |
| Scale | Bigger servers | CDN | Coalescing, shield, multi-CDN |
| Reliability | Ignored | Reconnect | Backup ingest, transcoder failover, slates |
| Cost | Ignored | Compression | Ladder by popularity, recording retention |

## 12. Concepts used

- [CDN](../../concepts/04-performance/cdn.md)
- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Network protocols](../../concepts/01-foundations/network-protocols.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)

## References

- Apple Developer, "Enabling Low-Latency HTTP Live Streaming (HLS)". https://developer.apple.com/documentation/http-live-streaming/enabling-low-latency-http-live-streaming-hls
- IETF RFC 8216, "HTTP Live Streaming". https://datatracker.ietf.org/doc/html/rfc8216
- SRT Alliance, "Secure Reliable Transport". https://www.srtalliance.org/
