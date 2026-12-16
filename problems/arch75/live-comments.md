# Design live comments for streams and live events

> Tier: Arch 75 · Difficulty: medium to hard · Concepts: [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [message queues](../../concepts/05-async-events/message-queues.md), [load balancing](../../concepts/04-performance/load-balancing.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md)

**In one line:** let millions of people watching the same live video or match post comments and reactions, and show them to everyone within a second or two, without the fan-out melting the servers.

<!-- anim: lc-fanout -->

## 1. Clarify requirements

**Functional**

- Viewers of a live video see new comments and reaction counts in near real time.
- Viewers post comments and reactions (hearts, emojis).
- Moderation: filter spam and abuse before showing; hosts can pin, delete, and slow-mode.
- Replay: comments appear at the right moment when the video is watched later.

**Non-functional**

- Largest event: 10M concurrent viewers on one video; 50K concurrent live videos in total.
- Delivery latency under 2 seconds.
- Delivery may drop or sample comments for very large streams; posting must not lose the commenter's own comment (they must see it).
- Cost-efficient: most streams are small, a few are enormous.

**Out of scope:** the video streaming itself (see [live streaming](live-streaming.md)), private chat (see [chat](../arch25/chat.md)).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Connections | 50M concurrent viewers in total | 500 gateway servers at 100K connections each |
| Comments | 10M viewers, 0.1% comment per second | 10K comments per second on one stream |
| Naive fan-out | 10M viewers × 10K comments | 100 billion deliveries per second: impossible |
| Capped fan-out | 10M viewers × 10 comments per second | 100M deliveries per second, batched into 20M pushes |
| Reactions | 10M viewers, 1% react per second | 100K reactions per second: aggregate, never forward one by one |
| Storage | All comments with video timestamp | Small: tens of GB per day |

<!-- anim: rt-calc -->

Two levers make it work: never deliver more comments than a person can read, and fan out once per gateway server rather than once per viewer.

## 3. API design

```text
WebSocket /live?video=55     (or SSE)
  server -> client: {type: comments, items: [{id, user, text, ts}], seq}
  server -> client: {type: reactions, counts: {heart: 1204, laugh: 88}, window: 1s}
  client -> server: {type: subscribe, video: 55, last_seq}
POST /videos/55/comments     {text, client_id}    -> {comment_id, status: visible | held}
POST /videos/55/reactions    {kind: heart}        (fire and forget, batched by the client)
GET  /videos/55/comments?from_ts=...&to_ts=...    (replay)
```

## 4. Data model

```mermaid
erDiagram
    LIVE_VIDEO {
        bigint video_id PK
        string state "live, ended"
        int viewer_count
        string mode "normal, slow, followers only"
    }
    COMMENT {
        bigint comment_id PK
        bigint video_id FK
        bigint user_id
        string text
        int video_offset_ms "for replay"
        string status "visible, held, removed"
        float quality_score
    }
    REACTION_COUNT {
        bigint video_id PK
        timestamp second PK
        string kind PK
        int count
    }
    GATEWAY_SUBSCRIPTION {
        string gateway_id PK
        bigint video_id PK
        int local_viewers
    }
    LIVE_VIDEO ||--o{ COMMENT : has
    LIVE_VIDEO ||--o{ REACTION_COUNT : aggregates
```

Comments go to a wide-column store keyed by `(video_id, time)`. Gateway subscriptions live in memory and in the pub/sub system, not in a database.

## 5. High-level design

```mermaid
flowchart TB
    V[Viewers]:::client --> LB[Connection load balancers]:::edge
    LB --> GW[Gateway servers<br/>WebSockets, local fan-out]:::svc
    V --> API[Comment and reaction API<br/>rate limits]:::svc
    API --> MOD[Spam and abuse filter]:::svc
    MOD --> ST[(Comment store<br/>by video and time)]:::db
    MOD --> PS[[Pub/sub<br/>channel per video]]:::queue
    API --> RA[Reaction aggregator<br/>counts per second]:::svc
    RA --> PS
    PS --> GW
    GW --> SEL[Per-viewer selection<br/>cap, rank, batch]:::svc
    PS --> TIER[Fan-out relays for huge streams]:::edge
    TIER --> GW
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: lc-flow -->

### A comment on a huge stream

```mermaid
sequenceDiagram
    participant A as Commenter
    participant P as Comment API
    participant M as Filter
    participant B as Pub/sub video 55
    participant R as Relay tier
    participant G as Gateways
    participant V as Viewers
    A->>P: post comment
    P->>M: spam and abuse check
    M-->>P: ok, quality 0.8
    P-->>A: visible (shown to author at once)
    P->>B: publish to video 55
    B->>R: one copy per relay
    R->>G: one copy per gateway
    G->>V: batched every 500 ms, capped per viewer
```

1. Viewers connect to gateways; each gateway subscribes once to the channel of every video its viewers watch.
2. A posted comment passes rate limits and filters, is stored, and published to the video's channel; the author sees it immediately via the API response.
3. For small streams the pub/sub delivers directly to the few gateways; for huge streams, a relay tier fans out to hundreds of gateways.
4. Each gateway selects what each viewer sees (cap, ranking, friends first) and pushes batched frames.
5. Failure path: a gateway crash drops its connections; clients reconnect with jitter to another gateway and resume from the last sequence number using a short recent buffer.

## 6. Deep dives

### Deep dive 1: fan-out per gateway, not per viewer

<!-- anim: ws-fanout -->

- The pub/sub channel's subscribers are gateway servers (hundreds), not viewers (millions). Each gateway does the last-mile fan-out in memory to its local connections.
- Route viewers of the same video to the same gateways where possible (consistent hashing on video id for big streams), so each gateway serves many viewers of one video and subscribes to fewer channels.
- For the very largest streams, a two-level tree (pub/sub → relays → gateways) keeps any single node's fan-out bounded.

### Deep dive 2: sampling, ranking and reactions

- A human can read a handful of comments per second. Above that, the gateway picks per viewer: comments from friends and the host, pinned and high-quality comments, and a sample of the rest.
- Batching every few hundred milliseconds turns many small messages into one frame, cutting syscalls and packets by an order of magnitude.
- Reactions are never forwarded individually: aggregators count per video per second and publish totals; clients animate the bursts locally.
- Slow mode and follower-only mode are product levers that reduce input when moderation or infrastructure is stretched.

### Deep dive 3: connections at scale and recovery

<!-- anim: lb-health -->

- Long-lived connections make deploys and failures bursty: drain gateways gradually (tell clients to reconnect over a few minutes), and make clients reconnect with random backoff.
- Keep a short per-video ring buffer (for example in Redis or in the relay tier) so reconnecting clients can catch up from their last sequence number.
- Gateways expose load (connections, CPU, outbound queue); the load balancer prefers less-loaded ones. Slow clients get their per-connection queue trimmed (drop old comments) instead of growing memory.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      V1[Viewers]:::client -->|poll every 2 s| A1[API]:::svc --> D1[(Comments table)]:::db
    end
    subgraph X100[100x]
      V2[Viewers]:::client --> G2[Gateways with local fan-out]:::svc
      C2[Commenters]:::client --> A2[API + filters]:::svc --> P2[[Pub/sub per video]]:::queue
      P2 --> R2[Relay tier for huge streams]:::edge --> G2
      A2 --> S2[(Wide-column store)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Polling the database | Thousands of viewers | Push over persistent connections |
| Quadratic fan-out | Big streams | Per-viewer cap and sampling |
| Pub/sub fan-out | Millions of subscribers | Subscribe gateways, relay tree |
| Reconnect storms | Gateway deploys or crashes | Gradual draining, jittered reconnects, catch-up buffer |
| Reaction floods | Every viewer tapping hearts | Aggregate per second |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Sample comments on big streams | Deliver all | Humans can't read them; cost is quadratic |
| At-most-once delivery for live view | Guaranteed delivery | Missing a comment is harmless; replay has the full history |
| Gateway-level subscriptions | Per-viewer subscriptions | Bounded pub/sub fan-out |
| Batched pushes | Push each comment | Far fewer frames and packets |
| Aggregated reactions | Individual reaction events | Counts are what viewers see |

## 9. Senior signals

- Does the quadratic fan-out math and designs around it.
- Subscribes gateways, not viewers, and uses a relay tree for the largest streams.
- Treats sampling and ranking as part of the design.
- Aggregates reactions.
- Plans for reconnect storms and slow consumers.
- Separates live delivery from durable storage for replay.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify scale, latency, moderation, replay |
| 5 to 10 | Estimate connections and fan-out |
| 10 to 15 | API: post, subscribe, replay |
| 15 to 25 | Architecture: gateways, pub/sub, store, filters |
| 25 to 33 | Fan-out strategy, sampling, batching |
| 33 to 40 | Reactions, connection management, failures |
| 40 to 45 | Trade-offs |

**Common mistakes:** one message per viewer per comment; polling; storing gateway subscriptions in a database; no plan for the biggest streams.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Post and show | Plus latency | Plus moderation, replay, giant streams |
| Estimation | None | Connections | Fan-out math, naive vs capped |
| Transport | Polling | WebSockets | Gateways, batching, resume by sequence |
| Fan-out | Per viewer | Pub/sub | Gateway subscriptions plus relay tree |
| Volume control | None | Rate limits | Sampling, ranking, slow mode, aggregated reactions |
| Failures | Ignored | Reconnect | Draining, jitter, catch-up buffer, slow clients |
| Storage | Ignored | Store comments | Time-keyed store for replay, separate from live path |

## 12. Concepts used

- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Message queues and pub/sub](../../concepts/05-async-events/message-queues.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)

## References

- Phoenix Framework, "The Road to 2 Million Websocket Connections in Phoenix". https://phoenixframework.org/blog/the-road-to-2-million-websocket-connections
- Discord Engineering, "How Discord Scaled Elixir to 5,000,000 Concurrent Users". https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users
- MDN, "The WebSocket API". https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API
