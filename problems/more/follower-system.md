# Design a follower system

> Tier: More problems · Difficulty: medium · Concepts: [sharding](../../concepts/03-distributing-data/sharding.md), [microservice patterns (outbox)](../../concepts/06-transactions-resilience/microservice-patterns.md), [idempotency](../../concepts/05-async-events/idempotency.md), [caching](../../concepts/04-performance/caching.md), [indexing](../../concepts/02-databases/indexing.md)

**In one line:** store who follows whom for a billion users, answering "who do I follow", "who follows me" and "does A follow B" in milliseconds, with accurate-enough counts, even for accounts with 100 million followers.

<!-- anim: fol-shard -->

## 1. Clarify requirements

**Functional**

- Follow and unfollow; private accounts need approval (pending requests).
- List following and followers (paginated, newest first); check whether A follows B (for buttons and privacy checks).
- Follower and following counts on profiles.
- Mutual follows ("followed by people you know"); block removes edges both ways.

**Non-functional**

- 1B users, 100B edges; some users have 100M+ followers.
- Edge checks are extremely frequent (every profile and post view): 1M per second.
- Follows: 50K per second at peak (spikes after viral moments).
- A follow is visible to the actor immediately; reverse lists and counts may lag by seconds.

**Out of scope:** recommendations ("who to follow") beyond simple mutuals, the feed.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Edges | 100B × 2 directions × 20 bytes | About 4 TB plus indexes and replicas |
| Edge checks | 1M per second | Cache and Bloom-style negative checks |
| Follow writes | 50K per second × 2 tables | 100K writes per second plus counters |
| Largest list | 100M followers | Must be paginated, never loaded whole |
| Shards | 4 TB ÷ 200 GB | About 20 to 40 shards per table with replicas |

<!-- anim: est-calc -->

## 3. API design

```text
PUT    /v1/users/{me}/following/{target}      -> {state: following | requested}   (idempotent)
DELETE /v1/users/{me}/following/{target}      (idempotent)
GET    /v1/users/{id}/following?cursor=&limit=50
GET    /v1/users/{id}/followers?cursor=&limit=50
GET    /v1/relationships?source={a}&targets=b,c,d   -> per target: following, followed_by, blocked
GET    /v1/users/{id}/counts                  -> {followers, following}
```

## 4. Data model

```mermaid
erDiagram
    FOLLOWING {
        bigint follower_id PK "shard key"
        bigint followee_id PK
        timestamp created_at
        string state "active, pending"
        bigint version
    }
    FOLLOWERS {
        bigint followee_id PK "shard key"
        bigint follower_id PK
        timestamp created_at
        bigint version
    }
    COUNTS {
        bigint user_id PK
        bigint followers
        bigint following
    }
    OUTBOX {
        bigint event_id PK
        string payload
        bool published
    }
```

## 5. High-level design

```mermaid
flowchart TB
    C[Clients and other services]:::client --> GS[Graph service]:::svc
    GS --> FW[(Following table<br/>sharded by follower)]:::db
    GS --> RC[(Relationship cache<br/>pair to state)]:::cache
    FW --> OB[[Outbox relay or CDC]]:::queue
    OB --> FR[(Followers table<br/>sharded by followee)]:::db
    OB --> CNT[Counter service<br/>sharded counters]:::svc --> CDB[(Counts)]:::cache
    OB --> DOWN[Feed, notifications, recommendations]:::svc
    GS --> FR
    GS --> CDB
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: fol-flow -->

### Relationship check

```mermaid
sequenceDiagram
    participant P as Profile page
    participant G as Graph service
    participant C as Relationship cache
    participant F as Following shard
    P->>G: does viewer follow targets b, c, d
    G->>C: multi-get pairs
    C-->>G: b yes, c miss, d no
    G->>F: lookup viewer to c on viewer's shard
    F-->>G: not following
    G->>C: cache viewer to c no, short TTL
    G-->>P: b following, c no, d no
```

1. The primary record is the following table, sharded by the follower, so a user's own follows are on one shard and a follow is a single-shard transaction with an outbox row.
2. A relay or change data capture publishes the follow event; consumers update the followers table (sharded by followee), counters, feeds and notifications, idempotently and in order per edge.
3. Relationship checks hit a cache of (a, b) pairs, falling back to a single-shard lookup in the following table.
4. Lists are paginated by created time from the relevant table; huge follower lists are never loaded whole.
5. Counts come from sharded counters updated by events and reconciled periodically from the tables.
6. Failure path: if the reverse-table consumer lags, followers lists are a few seconds behind; replaying the stream is safe because updates carry versions.

## 6. Deep dives

### Deep dive 1: two tables, two shard keys

- Queries go both directions, so store both: following by follower, followers by followee.
- Keep them consistent with an outbox or change data capture rather than a distributed transaction; the actor reads from the primary direction, so they see their own change at once.
- Per-edge ordering (partition events by edge) plus version checks handle follow then unfollow quickly.

<!-- anim: outbox -->

### Deep dive 2: celebrities and hot keys

- A user with 100M followers puts a big partition on one shard; split very large follower lists into sub-partitions (followee id + bucket).
- Follower counts for celebrities change thousands of times a second: use sharded counters or in-memory aggregation, and show approximate counts ("102M").
- Paging deep into 100M followers is rarely needed; cap pagination depth or offer search.

<!-- anim: shard-skew -->

### Deep dive 3: fast relationship checks

- Most checks are "no" (you do not follow most people): negative caching, or a per-user Bloom filter of followees for quick "definitely not".
- For users following a few thousand accounts, loading the whole following set into cache makes checks in-memory.
- Mutual follows: intersect my following set with target's followers; precompute for suggestions, or limit to the first N.
- Blocks are checked alongside follows and override them.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[App]:::client --> D1[(One follows table, two indexes)]:::db
    end
    subgraph X100[100x]
      C2[Services]:::client --> G2[Graph service]:::svc --> K2[(Relationship cache)]:::cache
      G2 --> F2[(Following shards)]:::db --> Q2[[CDC]]:::queue --> R2[(Followers shards with sub-partitions)]:::db
      Q2 --> N2[Sharded counters]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Reverse queries | One table sharded by follower | Second table sharded by followee |
| Celebrity partitions | 100M followers | Sub-partition, approximate counts |
| Check volume | Every page view | Pair cache, negative cache, Bloom filters |
| Follow spikes | Viral moments | Queue derived updates, rate-limit per user |
| Count drift | Lost or duplicate events | Idempotent updates, periodic reconciliation |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Two tables via outbox | Distributed transaction | Availability and simplicity, seconds of lag |
| Approximate counts | Exact count queries | Speed at scale |
| Cache pair checks | Query on every view | Read volume |
| Relational or wide-column store | Graph database | Queries are one hop; simpler to scale |

## 9. Senior signals

- Stores both directions with different shard keys and keeps them in sync with an outbox.
- Handles follow then unfollow ordering with versions.
- Deals with celebrity partitions and counters.
- Optimises relationship checks with caching and negative lookups.
- Right-sizes: a graph database is not needed for one-hop queries.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify queries, privacy, scale |
| 5 to 10 | Estimate edges and check rate |
| 10 to 15 | API and data model |
| 15 to 25 | Write path and two-table sync |
| 25 to 35 | Celebrities, counts, checks |
| 35 to 45 | Scaling, failure, trade-offs |

**Common mistakes:** one table with a secondary index across shards; exact counts with COUNT(*); loading a celebrity's follower list at once; ignoring unfollow races.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Follow | Plus lists | Plus checks, counts, private, blocks |
| Estimation | None | Edges | Edges, checks, write rate, largest list |
| Storage | One table | Two indexes | Two tables, shard keys, sub-partitions |
| Consistency | Ignored | Dual writes | Outbox or CDC with ordering and versions |
| Counts | COUNT(*) | Counter column | Sharded, approximate, reconciled |
| Checks | Query | Cache | Pair cache, negative cache, Bloom filters |
| Scaling | Ignored | Replicas | Hot keys, spikes, reconciliation |

## 12. Concepts used

- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Microservice patterns (outbox)](../../concepts/06-transactions-resilience/microservice-patterns.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Indexing](../../concepts/02-databases/indexing.md)

## References

- Bronson et al., "TAO: Facebook's Distributed Data Store for the Social Graph" (USENIX ATC 2013). https://www.usenix.org/conference/atc13/technical-sessions/presentation/bronson
