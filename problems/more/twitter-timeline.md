# Design the Twitter home timeline

> Tier: More problems · Difficulty: hard · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [caching](../../concepts/04-performance/caching.md), [message queues](../../concepts/05-async-events/message-queues.md), [sharding](../../concepts/03-distributing-data/sharding.md), [estimation](../../concepts/01-foundations/estimation.md)

**In one line:** when someone opens Twitter (X), show the latest tweets from the hundreds of accounts they follow in a few hundred milliseconds, for hundreds of millions of users, when some authors have 100 million followers.

This page goes deeper into timeline storage and the celebrity problem. For the general feed design see [Design a news feed](../arch25/news-feed.md).

<!-- anim: tt-cache -->

## 1. Clarify requirements

**Functional**

- Post tweets (text, media links); follow accounts.
- Home timeline: recent tweets from followed accounts, newest first (a ranked "For you" variant is a follow-up).
- User timeline: one account's tweets.
- Pagination backwards in time; new tweets appear on refresh.

**Non-functional**

- 300M daily users, 500M tweets a day; timeline reads about 300K per second at peak.
- Home timeline p99 under 300 ms.
- New tweets visible to followers within about 5 seconds (except celebrities, where seconds more are fine).
- Highly available reads; a stale timeline is better than an error.

**Out of scope:** search, trends, ads insertion, direct messages.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Tweets | 500M a day | About 6K per second, 20K at peak |
| Average fan-out | 200 active followers | About 1.2M timeline inserts per second |
| Celebrity tweet | 100M followers | 100M inserts for one tweet if pushed |
| Timeline reads | 300K per second | Each read: 1 cache list read + tweet multi-get |
| Timeline cache | 200M active × 800 entries × 20 bytes × 3 replicas | About 10 TB of RAM |

<!-- anim: est-calc -->

## 3. API design

```text
POST /2/tweets                      {text, media_ids?, reply_to?}    -> {id}
GET  /2/timelines/home?max_id=&count=50     -> [tweet...], next max_id
GET  /2/users/{id}/tweets?max_id=
POST /2/users/{id}/following       {target_user_id}
```

## 4. Data model

```mermaid
erDiagram
    TWEET {
        bigint tweet_id PK "time-ordered id"
        bigint author_id
        text body
        string media_refs
        bigint reply_to
    }
    USER_TWEETS {
        bigint author_id PK
        bigint tweet_id PK
    }
    FOLLOW {
        bigint follower_id PK
        bigint followee_id PK
    }
    HOME_TIMELINE_CACHE {
        bigint user_id PK
        string entries "capped list of tweet_id, author_id, flags"
    }
    USER {
        bigint user_id PK
        bigint follower_count
        bool fanout_on_read "celebrity"
        timestamp last_active
    }
    USER ||--o{ USER_TWEETS : writes
    USER_TWEETS ||--|| TWEET : refers
```

## 5. High-level design

```mermaid
flowchart TB
    W[Writer]:::client --> TS[Tweet service<br/>Snowflake ids]:::svc
    TS --> TDB[(Tweet store<br/>sharded by tweet id)]:::db
    TS --> UT[(User timelines<br/>by author)]:::db
    TS --> Q[[Fan-out queue]]:::queue
    Q --> FO[Fan-out workers]:::svc
    FO --> SG[(Social graph<br/>followers by followee)]:::db
    FO --> HC[(Home timeline cache<br/>Redis lists, replicated)]:::cache
    R[Reader]:::client --> TL[Timeline service<br/>merge and hydrate]:::svc
    TL --> HC
    TL --> UT
    TL --> TC[(Tweet cache)]:::cache
    TC --> TDB
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: tt-flow -->

### Reading a home timeline

```mermaid
sequenceDiagram
    participant R as Reader
    participant T as Timeline service
    participant H as Home cache
    participant U as User timelines
    participant C as Tweet cache
    R->>T: home timeline, count 50
    T->>H: LRANGE user 0 to 200
    T->>U: latest tweets of followed celebrities
    T->>T: merge by id, drop deleted and muted
    T->>C: multi-get 50 tweets and authors
    C-->>T: hydrated tweets
    T-->>R: timeline page and next cursor
```

1. A new tweet gets a time-ordered 64-bit id, is stored, and is appended to the author's user timeline.
2. For normal authors, fan-out workers page through followers, skip inactive ones, and push the id onto each active follower's capped home list (replicated in a few cache clusters).
3. Celebrities (above a follower threshold) are not fanned out; their tweets are merged in at read time.
4. Reading a timeline is one list read, a merge with a handful of celebrity timelines, filtering (deleted, muted, blocked) and a batched hydrate of tweet bodies.
5. Users who return after a long absence have no cached timeline; it is rebuilt by pulling recent tweets from the accounts they follow.
6. Failure path: if a cache replica is down, read another replica; if the whole cache is cold, fall back to pull-based assembly with stricter limits while caches warm.

## 6. Deep dives

### Deep dive 1: fan-out on write, on read, and the hybrid

- Push (fan-out on write) makes reads cheap and is right for most authors.
- Pull (fan-out on read) is right for authors with huge followings, and for inactive followers.
- The threshold is tuned by measuring write amplification versus read merge cost; it can also depend on how active the followers are.

<!-- anim: nf-fanout -->

### Deep dive 2: the timeline cache

- Store only ids (tweet id, author id, a few flags), capped to about 800 entries; older pages come from pull.
- Replicate each list to several clusters for read capacity and availability; writes go to all replicas asynchronously.
- Keep timelines only for recently active users; this cuts memory by a large factor.
- Deletes: do not rewrite millions of lists; filter deleted tweets at read time and let entries age out.

### Deep dive 3: ids, ordering and hydration

- Time-ordered ids (timestamp, worker id, sequence) make "newest first" a sort by id, and paging a `max_id` cursor.
- Hydration does a batched multi-get of tweet bodies and user objects; both are heavily cached and the hot set is small.
- Ranked timelines add a scoring step over a few hundred candidates; the cache then stores candidates rather than final order.

<!-- anim: id-snowflake -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      R1[Readers]:::client --> Q1[SQL join of follows and tweets]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      W2[Writers]:::client --> F2[[Fan-out queue]]:::queue --> FW[Workers]:::svc --> H2[(Replicated timeline caches)]:::cache
      R2[Readers]:::client --> T2[Timeline service]:::svc --> H2
      T2 --> C2[(Tweet and user caches)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Celebrity fan-out | 100M followers | Pull at read for celebrities |
| Fan-out lag | Peak events (finals, elections) | Prioritise active users, more workers, accept seconds of lag |
| Cache memory | All users, long lists | Active users only, ids only, capped length |
| Hot tweets | Viral tweet hydration | Tweet cache replicas, request coalescing |
| Join at read | Naive SQL | Precomputed timelines |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Hybrid fan-out | Pure push or pure pull | Balances write amplification and read cost |
| Ids only in cache | Full tweets in cache | Memory; single source for edits and deletes |
| Active users only | Timelines for everyone | Memory; rebuild on return |
| Filter deletes at read | Remove from all lists | Cheap deletes |

## 9. Senior signals

- Computes fan-out and cache size with numbers.
- Chooses hybrid fan-out with a tunable threshold.
- Stores ids and hydrates in batches.
- Limits cache to active users and caps list length.
- Handles deletes, mutes and blocks at read time.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify timelines, scale, freshness |
| 5 to 10 | Estimate fan-out and cache |
| 10 to 15 | API and data model |
| 15 to 25 | Write path and fan-out |
| 25 to 35 | Read path, celebrities, hydration |
| 35 to 45 | Cache design, failure, trade-offs |

**Common mistakes:** pure push with celebrities; storing full tweets in every timeline; building timelines for inactive users; SQL joins at read time.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show tweets | Plus pagination | Plus freshness, availability, scale |
| Estimation | None | QPS | Fan-out and cache memory numbers |
| Fan-out | One approach | Push with queue | Hybrid with threshold and active filter |
| Cache | Generic cache | Lists | Ids, capped, replicated, active-only |
| Read path | Join | Cache read | Merge celebrities, filter, batched hydrate |
| Ordering | Timestamps | Sorted ids | Snowflake ids and cursors |
| Failure | Ignored | Retries | Replica fallback, pull fallback, lag tolerance |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Back-of-envelope estimation](../../concepts/01-foundations/estimation.md)

## References

- Raffi Krikorian, "Timelines at Scale" (QCon San Francisco 2012). https://www.infoq.com/presentations/Twitter-Timeline-Scalability/
- Twitter Engineering, "Announcing Snowflake" (2010). https://blog.twitter.com/engineering/en_us/a/2010/announcing-snowflake
