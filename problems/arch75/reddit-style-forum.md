# Design a Reddit-style forum

> Tier: Arch 75 · Difficulty: medium · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [caching](../../concepts/04-performance/caching.md), [sharding](../../concepts/03-distributing-data/sharding.md), [message queues](../../concepts/05-async-events/message-queues.md), [CDN](../../concepts/04-performance/cdn.md)

**In one line:** communities where people post links and text, vote them up or down, and discuss them in deeply nested comment threads, with front pages ranked by a mix of votes and freshness.

<!-- anim: rf-hot -->

## 1. Clarify requirements

**Functional**

- Communities (subreddits) with posts: text, link, image.
- Upvote and downvote posts and comments; show scores.
- Listings per community and a personalised home page: hot, new, top (by day, week, all time), rising.
- Nested comment threads, sorted by best, top, new; collapse and "load more" for deep threads.
- Moderation per community: remove, lock, ban; reports.

**Non-functional**

- 50M daily users, mostly reading; logged-out traffic is a large share.
- Front page loads under 200 ms; votes reflected in rankings within seconds (exact counts can lag).
- Viral threads with 50K comments must still load quickly.
- Resistant to vote manipulation.

**Out of scope:** chat, ads, search (mention).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Page views | 50M users × 20 pages a day | 1B page views a day, about 12K per second, 50K at peak |
| Posts | 1M a day | Small write volume |
| Comments | 10M a day | About 120 per second |
| Votes | 100M a day | About 1,200 per second, spiky on viral posts |
| Listing reads | Most page views read a ranked list of 25 posts | Precompute listings |
| Comment trees | Big thread: 50K comments | Load top-level subset, paginate depth |

<!-- anim: est-calc -->

Reads outnumber writes 100 to 1, and a large share of reads are identical (popular pages, logged out). Precomputed listings plus CDN caching carry the load.

## 3. API design

```text
GET  /r/{community}/{hot|new|top|rising}?t=day&after={cursor}&limit=25
GET  /home?after=...                            (logged-in: merge of subscribed communities)
POST /r/{community}/posts                       {title, body | url}           -> {post_id}
POST /vote                                      {thing_id, dir: 1 | 0 | -1}   (idempotent per user)
GET  /posts/{id}/comments?sort=best&depth=8&limit=200
GET  /comments/{id}/children?after=...          ("load more")
POST /posts/{id}/comments                       {parent_id, body}
```

## 4. Data model

```mermaid
erDiagram
    COMMUNITY {
        bigint community_id PK
        string name UK
        int subscribers
    }
    POST {
        bigint post_id PK
        bigint community_id FK
        bigint author_id
        string title
        int ups
        int downs
        float hot_score
        timestamp created_at
    }
    COMMENT {
        bigint comment_id PK
        bigint post_id FK
        bigint parent_id "null for top level"
        string path "materialised path 001.004.002"
        int depth
        int score
        string body
    }
    VOTE {
        bigint user_id PK
        bigint thing_id PK
        int dir
        timestamp at
    }
    SUBSCRIPTION {
        bigint user_id PK
        bigint community_id PK
    }
    COMMUNITY ||--o{ POST : contains
    POST ||--o{ COMMENT : has
    COMMENT ||--o{ COMMENT : replies
```

Posts and comments are sharded by post id (a thread lives on one shard); votes by user id (to check "did I vote") with counts aggregated onto posts asynchronously.

## 5. High-level design

```mermaid
flowchart TB
    U[Browsers and apps]:::client --> CDN[CDN<br/>logged-out pages for a few seconds]:::cache
    CDN --> API[API servers]:::svc
    API --> LC[(Listing cache<br/>sorted sets per community and sort)]:::cache
    API --> PC[(Post and comment caches)]:::cache
    API --> DB[(Posts and comments DB<br/>sharded by post id)]:::db
    API --> VS[Vote service]:::svc
    VS --> VDB[(Votes by user)]:::db
    VS --> Q[[Vote and activity stream]]:::queue
    Q --> RK[Ranking workers<br/>scores, listings]:::svc
    RK --> LC
    Q --> AB[Anti-abuse<br/>vote rings, bots]:::svc
    API --> MOD[Moderation tools]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: rf-flow -->

### Loading a busy thread

```mermaid
sequenceDiagram
    participant U as User
    participant A as API
    participant C as Comment tree cache
    participant D as Comments DB
    U->>A: open post 9, sort best
    A->>C: precomputed sort order for post 9 best
    C-->>A: ordered comment ids (top 200 with depth)
    A->>C: comment bodies for those ids
    C-->>A: 190 hits
    A->>D: 10 missing comments
    D-->>A: rows
    A-->>U: tree with "load more" stubs
```

1. Logged-out page views are served by the CDN with a short TTL; logged-in views go to API servers.
2. Listings are read from precomputed sorted sets per community and sort order; post details come from caches.
3. Votes are stored per user (one vote per user per item) and emitted as deltas to a stream.
4. Ranking workers aggregate deltas per post every few seconds, recompute scores and update the sorted sets.
5. Failure path: if the ranking pipeline lags, listings are slightly stale but pages still load; if a cache shard fails, the DB serves reads behind request coalescing so it isn't stampeded.

## 6. Deep dives

### Deep dive 1: ranking formulas

- **Hot** = log10(net votes) ± age term. The logarithm means the first 10 votes count as much as the next 90; the age term steadily pushes posts down so the page changes.
- **Best** for comments uses a confidence bound on the upvote ratio (Wilson score), so a comment with 9 up and 1 down beats one with 1 up and 0 down.
- **Top** is per time window (today, week) from counters bucketed by time.
- Scores only change when votes change or time passes; hot ranking order between two posts doesn't depend on the current time (it is fixed at posting time plus votes), so stored scores stay valid.

### Deep dive 2: precomputed listings and the home page

<!-- anim: redis-leaderboard -->

- Each community keeps sorted sets for hot, new, top-day, top-week, holding only the top few thousand post ids; deeper pages fall back to the database.
- The personalised home page merges the hot lists of the user's subscribed communities (a k-way merge of a few hundred lists, cached per user for a short time). For users with thousands of subscriptions, sample or precompute.
- Logged-out pages are identical for everyone in a region and cached at the CDN for seconds, which absorbs most traffic spikes.

### Deep dive 3: comment trees and vote integrity

<!-- anim: cache-stampede -->

- Store comments with a parent id and a materialised path; precompute the sort order per post per sort, updated when votes arrive.
- Load the first N comments with depth limits; collapsed branches become "load more" stubs fetched on demand.
- Vote counts shown are approximate and slightly fuzzed; the vote table is the truth. Anti-abuse detects rings (same accounts voting together), new-account bursts and bots, and discounts their votes without telling them.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> A1[App]:::svc --> D1[(SQL with ORDER BY score)]:::db
    end
    subgraph X100[100x]
      U2[Users]:::client --> C2[CDN]:::cache --> A2[API pool]:::svc
      A2 --> L2[(Sorted-set listings)]:::cache
      A2 --> P2[(Post and comment caches)]:::cache
      A2 --> S2[(Sharded DB)]:::db
      V2[[Vote stream]]:::queue --> R2[Rankers]:::svc --> L2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Sorting at read time | Any real traffic | Precomputed sorted sets |
| Viral post write rate | Thousands of votes per second on one post | Aggregate deltas before updating |
| Huge threads | 50K comments | Precomputed order, depth limits, load more |
| Logged-out spikes | Links shared widely | CDN caching of rendered pages |
| Home page merge | Many subscriptions | Cache per user, cap or sample communities |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Async score updates | Synchronous ranking on each vote | Absorbs vote bursts; seconds of lag is fine |
| Approximate displayed counts | Exact live counts | Cheaper and hides manipulation feedback |
| Shard by post id | Shard comments by author | A thread loads from one shard |
| Sorted sets for the top few thousand | Full sorted index of everything | Small and fast; deep pages are rare |
| CDN for logged-out | Render each request | Most traffic is identical |

## 9. Senior signals

- Explains the hot formula and why it uses a logarithm and age.
- Precomputes listings and updates them from a vote stream.
- Handles comment trees with depth limits and lazy loading.
- Separates exact vote storage from displayed counts.
- Uses the CDN for logged-out traffic.
- Addresses vote manipulation.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify listings, votes, comments, scale |
| 5 to 10 | Estimate reads vs writes |
| 10 to 15 | API and data model |
| 15 to 23 | Architecture: caches, vote stream, rankers |
| 23 to 30 | Ranking formulas and listings |
| 30 to 38 | Comment trees |
| 38 to 45 | Abuse, viral spikes, trade-offs |

**Common mistakes:** `ORDER BY score` over all posts on every request; updating the post row on every vote synchronously; loading a whole 50K-comment tree at once.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Posts and votes | Plus comments | Plus sorts, home page, moderation |
| Estimation | None | Page views | Reads vs writes, viral spikes |
| Ranking | Votes only | Hot formula | Hot, best (confidence), top windows |
| Listings | Query on demand | Cache | Precomputed sorted sets from a vote stream |
| Comments | Flat | Tree | Materialised paths, depth limits, load more |
| Votes | Counter update | Per-user votes | Deltas, aggregation, abuse handling |
| Caching | None | Redis | CDN for logged-out, request coalescing |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [CDN](../../concepts/04-performance/cdn.md)

## References

- Evan Miller, "How Not To Sort By Average Rating" (Wilson score). https://www.evanmiller.org/how-not-to-sort-by-average-rating.html
- Reddit source code (archived), ranking functions in `_sorts.pyx`. https://github.com/reddit-archive/reddit
- Redis documentation, "Sorted sets". https://redis.io/docs/latest/develop/data-types/sorted-sets/
