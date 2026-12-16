# Design a chat system

> Tier: Arch 25 · Difficulty: medium · Concepts: [real-time delivery](../../concepts/08-specialised/realtime-delivery.md), [message queues](../../concepts/05-async-events/message-queues.md), [sharding](../../concepts/03-distributing-data/sharding.md), [idempotency](../../concepts/05-async-events/idempotency.md), [storage engines](../../concepts/02-databases/storage-engines.md)

**In one line:** build WhatsApp- or Messenger-style messaging: one-to-one and group chats delivered in real time, in order, never lost, synced across a user's devices, with presence, receipts and push notifications.

<!-- anim: chat-flow -->

## 1. Clarify requirements

**Functional**

- One-to-one and group chats (up to 500 members); text first, media by reference.
- Real-time delivery when online; push notification and later sync when offline.
- Message order preserved within a conversation; history across multiple devices.
- Sent, delivered and read receipts; online and last-seen presence; typing indicators.

**Non-functional**

- 500 million daily users, 20 billion messages per day.
- Delivery latency under 200 ms p99 between online users in the same region.
- No message loss after the sender sees "sent"; duplicates must not show twice.
- Highly available; long-lived connections survive server deploys gracefully.

**Out of scope:** end-to-end encryption details (mention the Signal protocol briefly), voice and video calls, very large broadcast channels (mention the switch to pull).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Messages | 20B per day ÷ 86,400 | About 230k per second, 700k at peak |
| Concurrent connections | 500M × 25% online at peak | About 125M sockets |
| Gateway servers | 125M ÷ 500k per server × 1.3 | About 330 servers |
| Storage per year | 20B × 200 B × 365 × 3 replicas | About 4.4 PB |
| Push notifications | Offline share of deliveries | Tens of thousands per second |

<!-- anim: chat-size -->

## 3. API design

```text
# Long-lived WebSocket (or MQTT) per device; frames in both directions
-> send      {client_msg_id, conv_id, body | media_ref}
<- ack       {client_msg_id, seq, server_ts}
<- message   {conv_id, seq, sender, body, server_ts}
-> received  {conv_id, up_to_seq}           (delivery receipt)
-> read      {conv_id, up_to_seq}           (read receipt)
-> typing    {conv_id}
<- presence  {user_id, online | last_seen}

# HTTPS
GET  /v1/sync?since={conv_id: seq, …}     -> missed messages per conversation
GET  /v1/conversations/{id}/messages?before_seq=…&limit=50
POST /v1/media                             -> upload URL, returns media_ref
```

The client-generated `client_msg_id` makes resends idempotent; the server-assigned per-conversation `seq` gives order and lets a device ask precisely for what it is missing.

## 4. Data model

```mermaid
erDiagram
    CONVERSATION {
        bigint conv_id PK
        string type "direct or group"
        bigint last_seq
    }
    MEMBER {
        bigint conv_id PK
        bigint user_id PK
        bigint read_up_to_seq
        bigint delivered_up_to_seq
    }
    MESSAGE {
        bigint conv_id PK "partition key"
        bigint seq PK "clustering key"
        bigint sender_id
        string client_msg_id
        string body
        string media_ref
        timestamp server_ts
    }
    USER_INBOX {
        bigint user_id PK
        bigint conv_id
        bigint last_seq "for the chat list"
    }
    CONVERSATION ||--o{ MEMBER : has
    CONVERSATION ||--o{ MESSAGE : contains
```

Messages live in a wide-column store (Cassandra, HBase, or a sharded MySQL) partitioned by `conv_id` and sorted by `seq`, so "latest 50 messages" is one sequential read. Very long conversations are split into time buckets to keep partitions bounded.

## 5. High-level design

```mermaid
flowchart TB
    D[Devices]:::client --> LB[L4 load balancer]:::edge
    LB --> GW[Gateway fleet<br/>holds WebSockets only]:::edge
    GW --> CS[Chat service<br/>stateless: seq, store, route]:::svc
    CS --> MS[(Message store<br/>by conversation)]:::db
    CS --> SEQ[(Sequence counters<br/>per conversation)]:::cache
    CS --> PR[(Presence and routing<br/>user to gateway, TTL)]:::cache
    CS --> BUS[[Per-gateway pub/sub channels]]:::queue
    BUS --> GW
    CS --> PQ[[Push queue]]:::queue --> PN[Push service to APNs and FCM]:::edge
    D -.media upload.-> OBJ[(Object storage + CDN)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Send and deliver

```mermaid
sequenceDiagram
    participant A as Sender device
    participant G as Gateway A
    participant C as Chat service
    participant S as Message store
    participant P as Presence
    participant H as Gateway B
    participant B as Receiver device
    A->>G: send client id c-71
    G->>C: forward
    C->>C: seq = next for conversation
    C->>S: write message seq 4031
    C-->>A: ack c-71 seq 4031 (one tick)
    C->>P: lookup receiver
    P-->>C: online on gateway B
    C->>H: deliver
    H->>B: message seq 4031
    B-->>C: received up to 4031 (two ticks)
```

1. The sender's device sends over its socket with a client message id; it retries until acked.
2. The chat service assigns the next sequence number for the conversation, stores the message, and acks the sender.
3. It looks up each recipient's gateway in the presence store and routes the message there; the gateway pushes it down the socket.
4. Recipients acknowledge receipt and later reading; those receipts flow back the same way.
5. Failure path: offline recipients get a push notification and sync on reconnect by sending their last seen `seq` per conversation. If a gateway dies, its clients reconnect elsewhere and sync; nothing was only in the gateway's memory.

## 6. Deep dives

### Deep dive 1: ordering, duplicates and multi-device sync

- Order is per conversation, from the server-assigned sequence (a counter per conversation in a fast store, or the database's own atomic increment). Do not trust device clocks.
- Duplicates: the server de-duplicates on `(conv_id, client_msg_id)`; the client de-duplicates on `seq`.
- Each device keeps its own cursor per conversation. Sync is "give me everything after seq X", which also makes a new phone catch up the same way.
- Gaps: if a device receives seq 4033 but last had 4031, it fetches 4032 before showing.

### Deep dive 2: connections and presence at scale

<!-- anim: ws-fanout -->

- Gateways only hold connections (hundreds of thousands each, using epoll and small per-connection buffers); all logic sits in stateless services, so gateways can be drained for deploys by asking clients to reconnect gradually.
- Presence: a heartbeat every 30 seconds refreshes `user → gateway` with a TTL in Redis. Last-seen is written lazily.
- Presence fan-out is expensive (every status change to every contact): only send it to contacts who currently have that chat open, or let clients poll presence for visible contacts.
- Mobile networks drop sockets often; quick reconnect plus sync matters more than a perfect socket.

<!-- anim: rt-compare -->

### Deep dive 3: groups, storage and push

- Groups: store the message once per conversation, fan out deliveries per online member grouped by gateway. Above a size limit, switch to pull (clients fetch on open) like a channel.
- Storage: write-heavy, read-recent; a wide-column store with partition by conversation fits. Old messages can move to cheaper storage; many apps keep history mostly on device.
- Push: collapse multiple notifications per conversation; respect mute settings; handle invalid device tokens.
- End-to-end encryption: the server routes opaque ciphertext; keys stay on devices; group messages use sender keys. Search and moderation then happen on device.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      D1[Devices]:::client --> S1[One server with sockets + Postgres]:::svc
    end
    subgraph X100[100x]
      D2[Devices]:::client --> G2[Gateway fleet per region]:::edge --> C2[Stateless chat services]:::svc
      C2 --> M2[(Wide-column store by conversation)]:::db
      C2 --> P2[(Presence cluster)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Socket count | Hundreds of millions online | Dedicated gateway tier, tuned kernels |
| Hot conversation | Huge active group | Pull model, rate limits, sharded fan-out |
| Presence storms | Everyone's status to everyone | Send only to viewers, batch, TTL |
| Reconnect storms | Gateway deploy or outage | Jittered reconnects, gradual drains |
| Cross-region users | Friends in different regions | Route to home region of conversation; replicate asynchronously |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Persist before delivering | Deliver then persist | "Sent" must mean it can't be lost |
| Per-conversation sequence | Global order or client timestamps | Order only matters within a chat; global order doesn't scale |
| WebSockets | Long polling | Lower overhead, server push both ways |
| Separate gateway tier | Logic in socket servers | Deploy logic without dropping connections |
| Store once per conversation | Copy per recipient inbox | Less storage; groups are cheap |

## 9. Senior signals

- Separates connection holding from message logic.
- Defines delivery guarantees precisely: ack after persist, idempotent resend, sync by sequence.
- Handles offline, multi-device and reconnect with one sync mechanism.
- Recognises presence fan-out as a cost problem.
- Explains group fan-out and when to switch to pull.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, scale, guarantees |
| 5 to 10 | Estimate messages per second, connections, storage |
| 10 to 15 | Protocol and APIs, ids and sequences |
| 15 to 25 | High-level design: gateways, chat service, store, presence |
| 25 to 33 | Ordering, duplicates, offline and sync |
| 33 to 40 | Groups, presence at scale, push |
| 40 to 45 | Multi-region, encryption, trade-offs |

**Common mistakes:** delivering before storing; ordering by client timestamps; one socket server that also holds state; sending presence updates to every contact.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Send messages | Plus groups and receipts | Plus guarantees, multi-device, scale |
| Estimation | None | Messages per second | Plus connections, gateways, storage |
| Connection layer | HTTP polling | WebSockets | Separate gateway tier, routing, drains |
| Delivery guarantees | Ignored | Retries | Persist then ack, idempotent ids, sync by seq |
| Ordering | Ignored | Timestamps | Per-conversation sequence, gap filling |
| Groups and presence | Ignored | Fan-out | Batching per gateway, pull for big groups, presence cost |
| Storage | Any DB | Sharded DB | Partition by conversation, buckets, tiers |

## 12. Concepts used

- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Storage engines](../../concepts/02-databases/storage-engines.md)

## References

- Discord Engineering, "How Discord Stores Trillions of Messages", 2023. https://discord.com/blog/how-discord-stores-trillions-of-messages
- Slack Engineering, "Real-time Messaging", 2023. https://slack.engineering/real-time-messaging/
- Meta Engineering, "Building Mobile-First Infrastructure for Messenger", 2014. https://engineering.fb.com/2014/10/09/production-engineering/building-mobile-first-infrastructure-for-messenger/
- Signal, "Technical information" (protocol specifications). https://signal.org/docs/
