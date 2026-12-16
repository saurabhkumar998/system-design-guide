# Design a social graph store

> Tier: Arch 75 · Difficulty: hard · Concepts: [sharding](../../concepts/03-distributing-data/sharding.md), [caching](../../concepts/04-performance/caching.md), [replication](../../concepts/03-distributing-data/replication.md), [multi-region](../../concepts/08-specialised/multi-region.md), [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md)

**In one line:** store billions of people and the trillions of connections between them (friends, follows, likes, comments) and answer "who is connected to whom" millions of times per second, worldwide.

<!-- anim: sg-hops -->

## 1. Clarify requirements

**Functional**

- Objects: users, pages, posts, photos, each with typed properties.
- Associations (edges): typed, directed, time-ordered links between objects: FRIEND (two-way), FOLLOWS, LIKED, AUTHORED, COMMENTED.
- Queries: get an object; list edges of a type from an object, newest first, paginated; count edges; check whether an edge exists.
- Add and remove edges; two-way edges kept in sync.
- Multi-hop queries (friends of friends) for recommendations, offline.

**Non-functional**

- Reads dominate: 99.8% reads, billions per second across the fleet at peak.
- Read latency: a few milliseconds; a page view issues hundreds of graph reads.
- Writes: hundreds of thousands per second; users must see their own writes immediately.
- Available across regions; eventual consistency for other users' views is acceptable.

**Out of scope:** ranking (see [news feed](../arch25/news-feed.md)), full-text search, the graph-analytics engine itself (mention).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Users | 2B | 2B user objects |
| Edges | 2B × (300 friends + likes, follows, ...) | Over 1 trillion edges |
| Edge size | id1, type, id2, time, small data: about 40 bytes | Tens of TB, before indexes and replicas |
| Reads | 1B daily users × 500 graph reads per session × several sessions | Millions to billions of reads per second at peak |
| Writes | Likes, comments, follows | Hundreds of thousands per second |
| Hot objects | A celebrity post with 50M likes | Edge lists far larger than average |

<!-- anim: est-calc -->

## 3. API design

A small, graph-shaped API (the TAO model), not general SQL:

```text
obj_get(id)                                   -> {type, data}
obj_add(type, data) / obj_update / obj_delete
assoc_add(id1, type, id2, time, data)         (and inverse for two-way types)
assoc_delete(id1, type, id2)
assoc_get(id1, type, [id2...])                -> edges that exist  (does Asha like post 9?)
assoc_range(id1, type, offset, limit)         -> newest edges first  (Asha's friends, page 1)
assoc_time_range(id1, type, high, low, limit)
assoc_count(id1, type)                        -> number of likes on post 9
```

## 4. Data model

```mermaid
erDiagram
    OBJECT {
        bigint id PK "shard id embedded in id"
        string otype "user, post, page"
        bigint version
        string data "serialized properties"
    }
    ASSOCIATION {
        bigint id1 PK
        string atype PK
        bigint id2 PK
        bigint time "for newest-first order"
        string data
    }
    ASSOC_COUNT {
        bigint id1 PK
        string atype PK
        bigint count
    }
    OBJECT ||--o{ ASSOCIATION : "source of"
    ASSOCIATION ||--|| ASSOC_COUNT : "counted in"
```

Edges are stored on the shard of their source `id1`, with an index on `(id1, atype, time)`. Object ids embed their shard number, so routing needs no lookup.

## 5. High-level design

```mermaid
flowchart TB
    W[Web and API servers]:::client --> F[Follower cache tier<br/>per region, many replicas]:::cache
    F --> L[Leader cache tier<br/>one leader per shard]:::cache
    L --> DB[(MySQL shards<br/>objects and edges)]:::db
    DB --> RP[(Replica in other regions)]:::db
    RP --> F2[Follower caches in other regions]:::cache
    L -.invalidations.-> F
    DB --> CDC[[Change stream]]:::queue
    CDC --> IDX[Search, feed, analytics]:::svc
    CDC --> GX[Offline graph processing<br/>friends of friends]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: sg-flow -->

### Liking a post from another region

```mermaid
sequenceDiagram
    participant W as Web server EU
    participant F as Follower cache EU
    participant L as Leader cache for shard
    participant M as Primary DB in US
    participant R as Replica DB EU
    W->>F: assoc_add Asha LIKED post 9
    F->>L: forward write to shard leader
    L->>M: insert edge, update count
    M-->>L: ok
    L-->>F: ok, refresh Asha and post 9 entries
    F-->>W: ok (Asha sees her like)
    M-)R: async replication
    R-)F: invalidate stale entries in EU caches
```

1. Web servers talk only to a follower cache in their region; it understands the graph API and caches objects, edge lists and counts.
2. Misses go to the leader cache for the shard, which reads the database and protects it from stampedes.
3. Writes go through the leader to the shard's primary database (possibly in another region); the leader updates its cache and sends invalidations.
4. The writing user's follower is updated synchronously, giving read-your-writes; others converge as replication and invalidations arrive.
5. Failure path: if a leader cache fails, followers route to a backup; if the primary region of a shard fails, a replica is promoted and the shard's writes move there.

## 6. Deep dives

### Deep dive 1: graph-aware caching

<!-- anim: cache-stampede -->

- A generic key-value cache stores whole lists and invalidates them on every change. A graph-aware cache can apply an edge insert to a cached list in place and adjust a cached count, so hot lists stay warm.
- Two tiers: many follower caches per region absorb reads; one leader per shard keeps consistency for writes and serialises cache fills.
- Hot objects (a celebrity post) are replicated to extra follower shards or cached in the web server's local memory for a short time.
- Negative caching ("Asha has not liked post 9") matters: most "does edge exist" checks answer no.

### Deep dive 2: sharding and two-way edges

<!-- anim: shard-skew -->

- Shard by source id (`id1`), so all of an object's outgoing edges of a type are one range scan on one shard. Many more logical shards than servers, so they can be moved.
- Two-way edges (FRIEND) are two rows on two shards. Write both: the second write is asynchronous and retried, with a repair job that finds edges without their inverse. Briefly, Asha may see Ben as a friend a moment before Ben sees Asha.
- Huge edge lists (followers of a celebrity) are paginated by time and kept as separate counted structures; never load them whole.

### Deep dive 3: multi-hop queries and consistency across regions

<!-- anim: replication-flow -->

- Online queries stay one or two hops with limits. Friends-of-friends for "people you may know" is computed in batch over a graph snapshot (or with sampling) and stored as a ready list.
- Cross-region: each shard has one primary region; other regions hold read replicas. Writes from far away pay the cross-region latency, which is acceptable because writes are rare.
- Read-your-writes is local (the follower that took the write is updated); other users get eventual consistency within about a second.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> D1[(One SQL DB<br/>friends table + joins)]:::db
    end
    subgraph X100[100x]
      A2[Web tier]:::client --> F2[Follower caches]:::cache --> L2[Leader caches]:::cache
      L2 --> S2[(Thousands of MySQL shards)]:::db
      S2 --> R2[(Cross-region replicas)]:::db
      S2 --> B2[Offline graph jobs]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Joins for friend lists | Millions of users | Edge lists stored per source, range scans |
| Database read load | Billions of reads | Two-tier graph-aware cache |
| Hot objects | Viral posts, celebrities | Extra cache replicas, client-side short caching |
| Two-way consistency | Inverse write fails | Async retry and repair job |
| Multi-hop queries | Friends of friends online | Offline computation, limits, sampling |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Restricted graph API | General graph query language | Predictable, cacheable, fast |
| Relational shards underneath | Native graph database | Proven at scale, operations tooling, one-hop queries dominate |
| Eventual consistency for others | Global strong consistency | Latency and availability across regions |
| Read-your-writes locally | No guarantee | Users notice their own missing likes |
| Offline multi-hop | Online traversal | Fan-out explodes past one or two hops |

## 9. Senior signals

- Separates objects from typed associations and designs the API around one-hop queries.
- Shards by source id and explains two-way edges.
- Uses a graph-aware, two-tier cache with leaders for consistency.
- Quantifies why multi-hop queries go offline.
- Gives a clear consistency story: read-your-writes plus eventual.
- Handles hot objects.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify edge types, queries, consistency |
| 5 to 10 | Estimate objects, edges, read rate |
| 10 to 17 | API and data model |
| 17 to 25 | Storage: sharding by source, indexes, two-way edges |
| 25 to 33 | Caching tiers and invalidation |
| 33 to 40 | Regions and consistency |
| 40 to 45 | Multi-hop, hot objects, trade-offs |

**Common mistakes:** a single friends table with joins; sharding edges by edge id (lists scattered everywhere); promising strongly consistent global reads; running friends-of-friends on every request.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store friends | Plus queries | Plus edge types, counts, regions, read ratio |
| Estimation | None | Users | Edges, read rate, hot objects |
| Data model | Tables + joins | Edge table | Objects + typed associations by source, time index |
| Sharding | None | By user | By source id, two-way edges, logical shards |
| Caching | None | Key-value cache | Graph-aware two tiers, leaders, invalidation |
| Consistency | Ignored | Eventual | Read-your-writes, cross-region primaries |
| Multi-hop | Online | Limits | Offline computation with reasons |

## 12. Concepts used

- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)
- [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md)

## References

- Bronson et al., "TAO: Facebook's Distributed Data Store for the Social Graph" (USENIX ATC 2013). https://www.usenix.org/conference/atc13/technical-sessions/presentation/bronson
- Twitter Engineering, "FlockDB" (repository README). https://github.com/twitter-archive/flockdb
