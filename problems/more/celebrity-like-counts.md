# Design like counts for celebrity posts

> Tier: More problems · Difficulty: medium · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [sharding](../../concepts/03-distributing-data/sharding.md), [caching](../../concepts/04-performance/caching.md), [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md)

**In one line:** record likes on posts where a single post can receive tens of thousands of likes per second, show each viewer whether they liked it and a near-live total, and never count the same person twice.

<!-- anim: cl-shards -->

## 1. Clarify requirements

**Functional**

- Like and unlike a post; a user can like a post at most once.
- Show "you liked this" and a total count (rounded for big numbers) on every view.
- List of who liked (paginated, friends first).
- Creator analytics: likes over time.

**Non-functional**

- Typical post: a few likes per minute. Celebrity post: 20K or more likes per second for minutes after posting.
- Reads: millions of views per second on hot posts.
- Counts may lag a second or two; "did I like it" must be correct for the user.
- No double counting from retries or double taps.

**Out of scope:** feed ranking, notifications to the creator (mention batching).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Peak likes on one post | 20K per second | Far above what one counter key or one DB row can take safely |
| Total likes | 2B per day | 23K per second average across all posts |
| Like records | 2B × 30 bytes | 60 GB per day |
| Count reads | 2M per second on hot posts | Served from cache |

<!-- anim: est-calc -->

## 3. API design

```text
PUT    /v1/posts/{id}/like      (idempotent: liking twice is still one like)
DELETE /v1/posts/{id}/like
GET    /v1/posts/{id}/likes/summary  -> {count, viewer_liked, friends_who_liked: [...]}
GET    /v1/posts/{id}/likes?cursor=...
```

## 4. Data model

```mermaid
erDiagram
    POST_LIKE {
        string post_id PK
        string user_id PK
        timestamp at
    }
    COUNTER_SHARD {
        string post_id PK
        int shard PK
        bigint count
    }
    USER_LIKES {
        string user_id PK
        string post_id PK
        timestamp at
    }
    POST_LIKE ||--o{ COUNTER_SHARD : summed_into
```

## 5. High-level design

```mermaid
flowchart TB
    U[Apps]:::client --> API[Like API]:::svc
    API --> LS[(Likes store: unique post and user)]:::db
    API --> Q[[Like events]]:::queue
    Q --> AGG[Counter aggregators: batch per post per second]:::svc --> CS[(Sharded counters)]:::cache
    Q --> UL[(User likes index)]:::db
    Q --> NT[Creator notifications, batched]:::svc
    V[Viewers]:::client --> RD[Read API]:::svc --> CC[(Count cache, 1 s)]:::cache --> CS
    RD --> UL
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: cl-flow -->

### A like

```mermaid
sequenceDiagram
    participant U as User
    participant A as Like API
    participant L as Likes store
    participant Q as Events
    participant C as Counters
    U->>A: like post 9
    A->>L: insert post 9 and user 4411 if absent
    L-->>A: inserted
    A->>Q: LikeAdded
    A-->>U: liked
    Q->>C: batched increment to a random shard
```

1. The like is a conditional insert keyed by (post, user); a repeat returns success without a new event.
2. Only new likes emit events; unlikes emit LikeRemoved after a successful delete.
3. Aggregators batch events per post (for example every second) and add the sum to one of N counter shards.
4. Reads sum the shards, cached for a second; "viewer liked" comes from the user's likes index.
5. Hot posts are detected automatically (rate over threshold) and get more shards.
6. Failure path: if aggregators crash, they replay events from the last committed offset; increments are applied with a per-batch id so a replay does not double-add, and a periodic job recounts from the likes store to correct drift.

## 6. Deep dives

### Deep dive 1: hot keys

- One counter key or row is one machine's lock or CPU; spread it over N shards chosen at random.
- Start with one shard; promote a post to many shards when its rate crosses a threshold.
- Reads sum N keys, cached briefly.

<!-- anim: shard-skew -->

### Deep dive 2: exactly once in the count

- The likes store with a unique key is the truth; the counter is derived.
- Aggregators commit offsets and apply batch ids idempotently; reconciliation recounts periodically.
- Unlike then like within one batch nets to zero.

<!-- anim: idempotent-retry -->

### Deep dive 3: writes to the likes store

- Partition by (post, hash of user) for hot posts so one post's likes spread across partitions.
- "Did I like it" is answered from the user-keyed index (partitioned by user), written from events.
- Who-liked lists show friends first by intersecting with the viewer's friend list.

<!-- anim: hash-ring -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[API]:::svc --> D1[(UPDATE posts SET likes = likes + 1)]:::db
    end
    subgraph X100[100x]
      A2[API]:::svc --> L2[(Partitioned likes store)]:::db
      A2 --> Q2[[Events]]:::queue --> G2[Aggregators]:::svc --> S2[(N counter shards)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Row lock on the post | Thousands of likes per second | Derived sharded counters |
| One partition of likes | Celebrity post | Partition by post and user hash |
| Count reads | Millions of viewers | One-second cache, rounded display |
| Creator notification spam | Every like | Batch notifications |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Approximate live count | Exact synchronous count | Throughput; reconciled later |
| Dynamic sharding | Fixed many shards for all posts | Most posts are cold; avoid read cost |
| Unique likes store as truth | Counter only | Prevents double likes, enables lists |

## 9. Senior signals

- Separates "did I like it" (exact) from "how many" (approximate, fast).
- Shards hot counters and batches increments.
- Makes replays safe and reconciles drift.
- Detects hot posts automatically.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify consistency needs for each read |
| 5 to 10 | Estimate peak per post |
| 10 to 15 | API and data |
| 15 to 25 | Like write path |
| 25 to 35 | Counters, sharding, batching |
| 35 to 45 | Exactly once, reconciliation, trade-offs |

**Common mistakes:** incrementing a column on the post row; counting retries twice; a fixed huge number of shards for every post.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Count likes | Plus unique | Plus per-read consistency needs |
| Uniqueness | None | Check then insert | Unique key, idempotent API |
| Counter | Column update | Cache | Sharded, batched, dynamic shards |
| Reads | Count query | Cache | Sum shards, cached, rounded |
| Correctness | Ignored | Retries | Idempotent batches, reconciliation |
| Hot posts | Ignored | Bigger DB | Detection, spread writes and storage |
| Side effects | Inline | Queue | Events for index, notifications |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
