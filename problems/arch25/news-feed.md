# Design a news feed

> Tier: Arch 25 · Difficulty: medium · Concepts: [caching](../../concepts/04-performance/caching.md), [message queues](../../concepts/05-async-events/message-queues.md), [sharding](../../concepts/03-distributing-data/sharding.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [API design](../../concepts/01-foundations/api-design.md)

**In one line:** build a Facebook-, Instagram- or X-style home feed: when someone posts, their followers see it in a ranked, paginated feed within seconds, even when the author has a hundred million followers.

<!-- anim: nf-flow -->

## 1. Clarify requirements

**Functional**

- Users post text and media; users follow other users.
- Home feed: posts from people you follow, ranked (or reverse-chronological), paginated with infinite scroll.
- Likes and comments counts shown on posts.

**Non-functional**

- 500M daily users; each opens the feed about 10 times a day.
- Feed load under 200 ms p99; a new post visible to followers within a few seconds.
- Read-heavy: about 100 feed reads per post written.
- Eventual consistency is fine (a post appearing a few seconds late is OK).

**Out of scope:** the ranking model's features (cover where ranking sits), ads, stories, messaging.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Feed reads | 500M × 10 ÷ 86,400 | About 58k per second, 150k at peak |
| Posts | 500M × 1 per day ÷ 86,400 | About 6k per second |
| Fan-out writes (push) | 6k × 200 average followers | 1.2M feed inserts per second |
| Feed cache | 500M users × 500 ids × 8 B | About 2 TB of ids in memory |
| Media | 100M media posts × 2 MB | 200 TB per day, served by CDN |

<!-- anim: nf-fanout -->

## 3. API design

```text
POST /v1/posts                 {text, media_ids[], visibility}   -> 201 {post_id}
GET  /v1/feed?cursor=…&limit=20 -> {posts: [{post_id, author, text, media, counts}], next_cursor}
POST /v1/users/{id}/follow
DELETE /v1/users/{id}/follow
POST /v1/posts/{id}/like
```

Use cursor pagination (the last seen rank position or post id), not page numbers, so new posts arriving at the top don't shift or duplicate items.

<!-- anim: pagination-demo -->

## 4. Data model

```mermaid
erDiagram
    USER {
        bigint user_id PK
        string name
        int follower_count
        bool is_celebrity "derived from follower count"
    }
    FOLLOW {
        bigint follower_id PK
        bigint followee_id PK
        timestamp created_at
    }
    POST {
        bigint post_id PK "time-sortable id"
        bigint author_id
        string text
        string media_refs
        timestamp created_at
    }
    FEED_CACHE {
        bigint user_id PK
        string post_ids "most recent 500, newest first"
    }
    USER ||--o{ POST : writes
    USER ||--o{ FOLLOW : follows
```

- Posts are sharded by `post_id` (or author), with a time-sortable id so "recent posts by author X" is a cheap range read.
- The follow graph is stored both ways (followers of X, followees of Y) for fast lookups in both directions.
- The feed cache stores only post ids; content is "hydrated" from post and user caches at read time.

## 5. High-level design

```mermaid
flowchart TB
    A[Author]:::client --> PS[Post service]:::svc
    PS --> PDB[(Posts DB, sharded)]:::db
    PS --> MQ[[Fan-out queue]]:::queue
    MQ --> FW[Fan-out workers]:::svc
    FW --> G[(Social graph)]:::db
    FW --> FC[(Feed cache<br/>Redis lists of ids)]:::cache
    R[Reader]:::client --> FS[Feed service<br/>merge, rank, hydrate]:::svc
    FS --> FC
    FS --> CEL[(Recent posts of celebrities<br/>cached per author)]:::cache
    FS --> PC[(Post and user caches)]:::cache
    FS --> RK[Ranking service]:::svc
    PC --> PDB
    R -.media.-> CDN[CDN]:::edge
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Read path

```mermaid
sequenceDiagram
    participant R as Reader
    participant F as Feed service
    participant C as Feed cache
    participant K as Celebrity posts cache
    participant M as Ranking
    participant P as Post cache
    R->>F: GET feed cursor
    F->>C: ids pushed to my feed
    F->>K: recent posts of celebrities I follow
    F->>M: rank about 500 candidates
    M-->>F: ordered ids
    F->>P: hydrate 20 posts in one batch
    P-->>F: content, authors, counts
    F-->>R: 20 posts and next cursor
```

1. On post: store the post, return to the author, publish a fan-out event.
2. Fan-out workers page through the author's followers and push the post id into each active follower's feed list (trimmed to a few hundred).
3. Authors above a follower threshold are not fanned out; their posts sit in a per-author recent list.
4. On read: take the pushed ids, add recent celebrity posts, rank, hydrate the top 20, return with a cursor.
5. Failure path: if the feed cache for a user is missing (new or long-inactive user, cache node lost), rebuild it by pulling recent posts from followees; if ranking times out, fall back to reverse-chronological.

## 6. Deep dives

### Deep dive 1: push, pull or hybrid

| Approach | Write cost | Read cost | Problem |
| --- | --- | --- | --- |
| Push (fan-out on write) | Followers per post | One list read | Celebrity posts mean millions of writes; wasted on inactive users |
| Pull (fan-out on read) | One write | Query every followee | Slow, expensive reads, which are 100× more common |
| Hybrid | Push for normal authors | Merge a few celebrity lists | The standard answer |

Also skip fan-out to users inactive for weeks; rebuild their feed when they return.

### Deep dive 2: ranking

- Candidate generation (pushed ids plus celebrity posts plus possibly recommended posts), then a model scores each candidate on predicted engagement (like, comment, dwell time), relationship strength and recency.
- Ranking runs at read time on a few hundred candidates; heavy features are precomputed.
- Keep a deterministic order for one feed session so scrolling doesn't reshuffle; the cursor encodes the session.
- Diversity rules: don't show five posts in a row from one author.

### Deep dive 3: caches, counts and deletes

- Hydration hits post, user and count caches in batch requests; a feed page should be a handful of round trips.
- Like counts are hot: increment in a counter cache and write behind to the database; show approximate counts.
- Deleted or privacy-changed posts: filter at hydration time (the post cache says "deleted"), so you never need to remove ids from millions of feed lists.
- Cache stampedes on viral posts: request coalescing and a local in-process cache.

<!-- anim: cache-stampede -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      R1[Reader]:::client --> Q1[(SQL: posts JOIN follows ORDER BY time)]:::db
    end
    subgraph X100[100x]
      R2[Reader]:::client --> F2[Feed service + ranking]:::svc
      F2 --> C2[(Feed cache cluster)]:::cache
      W2[Fan-out workers, hybrid]:::svc --> C2
      F2 --> P2[(Post and count caches)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Join query per read | Thousands of users | Precomputed feeds in cache |
| Celebrity fan-out | Millions of followers | Hybrid pull for big accounts |
| Fan-out backlog | Traffic spikes | Queue, autoscale workers, prioritise active users |
| Feed cache memory | Hundreds of millions of users | Store ids only, trim lists, skip inactive users |
| Hot posts | Viral content | Counter caches, local caches, coalescing |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Hybrid fan-out | Pure push or pure pull | Cheap reads without celebrity write storms |
| Ids in feed cache, hydrate on read | Store full posts in each feed | Memory, and edits or deletes apply instantly |
| Async fan-out | Synchronous on post | Author's request stays fast |
| Cursor pagination | Offset pagination | Stable under new inserts |
| Ranking at read time | Rank at write time | Uses fresh engagement signals |

## 9. Senior signals

- Estimates fan-out writes and notices the read to write ratio drives the design.
- Explains push vs pull and lands on hybrid with a threshold.
- Stores ids, hydrates at read time, and handles deletes by filtering.
- Puts ranking in the read path with candidate generation, and a fallback.
- Handles inactive users, hot posts and cursor pagination.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify feed type, scale, freshness, ranking |
| 5 to 10 | Estimate reads, posts, fan-out writes, cache size |
| 10 to 15 | APIs and data model |
| 15 to 25 | Push vs pull, hybrid design |
| 25 to 33 | Read path: merge, rank, hydrate, paginate |
| 33 to 40 | Caching, counts, deletes, hot posts |
| 40 to 45 | Failure handling and trade-offs |

**Common mistakes:** running a big join per feed load; pure push with celebrity accounts; storing full post content in every feed; offset pagination.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show posts | Plus ranking and pagination | Plus freshness, latency, read-heavy ratio |
| Estimation | None | Reads per second | Plus fan-out writes and cache size |
| Fan-out | Join per read | Push or pull | Hybrid with threshold and inactive users |
| Read path | Ignored | Cache read | Merge, rank, batch hydrate, cursor |
| Ranking | Ignored | Chronological | Candidates plus model with fallback |
| Caching | Ignored | Feed cache | Ids only, post and count caches, hot keys |
| Edge cases | Ignored | Deletes | Deletes, privacy, cache rebuild, spikes |

## 12. Concepts used

- [Caching](../../concepts/04-performance/caching.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [API design](../../concepts/01-foundations/api-design.md)

## References

- Silberstein et al., "Feeding Frenzy: Selectively Materializing Users' Event Feeds", SIGMOD 2010. https://dl.acm.org/doi/10.1145/1807167.1807224
- X (Twitter) Engineering, "Twitter's Recommendation Algorithm", 2023. https://blog.x.com/engineering/en_us/topics/open-source/2023/twitter-recommendation-algorithm
- Meta Engineering, "TAO: The power of the graph", 2013. https://engineering.fb.com/2013/06/25/core-infra/tao-the-power-of-the-graph/
- Instagram Engineering, "Powered by AI: Instagram's Explore recommender system", 2019. https://ai.meta.com/blog/powered-by-ai-instagrams-explore-recommender-system/
