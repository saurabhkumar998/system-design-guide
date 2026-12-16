# Design top-K rankings (trending and charts)

> Tier: Arch 50 · Difficulty: medium to hard · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [Kafka](../../concepts/05-async-events/kafka.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [Bloom filter and sketches](../../concepts/08-specialised/bloom-filter.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)

**In one line:** count a firehose of events (song plays, video views, hashtags, searches) and answer "what are the top 10 right now, this hour, today?" in milliseconds.

<!-- anim: topk-cms -->

## 1. Clarify requirements

**Functional**

- Ingest events such as "song 17 played in India".
- Return the top K items (K up to 100) for time windows: last 5 minutes, last hour, today, this week, all time.
- Filter by dimension: global, per country, per genre.
- Show approximate counts next to each item.

**Non-functional**

- Ingest 1M events per second at peak.
- Reads in under 50 ms; rankings no more than about 1 minute stale for short windows.
- Short windows may be approximate; daily and all-time charts should be exact (they may feed payouts or editorial charts).
- Robust against a few items being extremely hot (skew).

**Out of scope:** personalised recommendations (see [recommendations](../arch25/recommendations.md)), fraud detection of fake plays (mention filtering).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Events | 1M per second at peak, 30B per day | About 3 TB per day at 100 bytes each |
| Distinct items | 100M songs or videos | Exact per-item counters per window: big |
| Exact counters for 1 minute | Up to tens of millions of active items × 16 bytes | Hundreds of MB per minute window per dimension |
| Count-min sketch | 4 rows × 2^20 counters × 4 bytes | 16 MB, whatever the number of items |
| Dimensions | 200 countries × 20 genres | Thousands of rankings to keep |
| Reads | 50K per second | Must be served from pre-computed results |

<!-- anim: est-calc -->

The read side is easy (pre-compute and cache). The write side decides the design: you can't increment one shared counter per event, and you can't keep exact counts for every item in every window cheaply.

## 3. API design

```text
POST /events                     [{item_id, type: play, user_id, country, ts}]   (batched, 202)
GET  /top?window=1h&k=10&country=IN&genre=pop
     -> {window_end, items: [{item_id, count, rank, change}], approximate: true}
GET  /top?window=day&date=2026-12-15&k=100           (exact, from batch)
```

## 4. Data model

```mermaid
erDiagram
    MINUTE_RANKING {
        string key PK "dim:IN:pop:minute:12:41"
        string member "item_id"
        float score "count in that minute"
    }
    WINDOW_RANKING {
        string key PK "dim:IN:pop:1h"
        string member "item_id"
        float score
        timestamp computed_at
    }
    DAILY_COUNT {
        date day PK
        string item_id PK
        string dimension PK
        bigint exact_count
    }
    RAW_EVENT {
        string event_id PK
        string item_id
        string user_id
        string country
        timestamp ts
    }
    MINUTE_RANKING }o--|| WINDOW_RANKING : "merged into"
    RAW_EVENT }o--|| DAILY_COUNT : "batch counted into"
```

Minute and window rankings live in Redis sorted sets (bounded to a few hundred members each). Raw events go to the data lake; exact daily counts sit in a column store.

## 5. High-level design

```mermaid
flowchart TB
    C[Players and apps]:::client --> I[Ingest API<br/>validate, batch]:::svc
    I --> K[[Kafka: events<br/>partitioned by item id]]:::queue
    K --> A[Stream aggregators<br/>per-minute counts + sketch]:::svc
    A --> M[Top-k merger<br/>per window and dimension]:::svc
    M --> R[(Redis sorted sets<br/>rankings)]:::cache
    API[Rankings API]:::svc --> R
    C --> API
    K --> L[(Data lake<br/>raw events)]:::db
    L --> B[Daily batch job<br/>exact counts, fraud filtered]:::svc
    B --> W[(Column store<br/>exact charts)]:::db
    API --> W
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: topk-flow -->

### From event to ranking

```mermaid
sequenceDiagram
    participant P as Player
    participant I as Ingest
    participant K as Kafka
    participant A as Aggregator
    participant M as Merger
    participant R as Redis
    P->>I: plays batch (song 17 and others)
    I->>K: append, key song 17
    K->>A: consume partition 9
    A->>A: count song 17 in minute 12 41
    A->>M: minute closed, local top 200 and counts
    M->>R: ZADD minute set, rebuild 1h set
    Note over R: reads hit the prepared 1h set
```

1. Clients batch events; the ingest tier validates and appends them to Kafka, partitioned by item id.
2. Aggregators keep in-memory counts per item per minute for the items in their partitions (exact for the minute, since each item lives in one partition) and also feed a count-min sketch if the item space is too large.
3. When a minute closes (watermark passed), each aggregator emits its local top N candidates; the merger produces the global minute ranking and rebuilds the sliding windows from the last 60 or 1,440 minute rankings.
4. The API reads the pre-computed sorted set for the requested window and dimension.
5. Failure path: aggregators checkpoint state with Kafka offsets, so a crash replays a few seconds of events without double counting; late events beyond the allowed lateness only reach the exact batch counts.

## 6. Deep dives

### Deep dive 1: exact vs approximate counting

- **Exact with partitioning:** partitioning by item id means each item's count lives in exactly one aggregator, so local counts are exact and the local top N is exact for that partition. The global top K is then the top K among the union of local top K lists. This is exact for a single window.
- **When memory runs out:** a count-min sketch gives an overestimate for any item in fixed memory, and a small heap keeps the current heavy hitters. Algorithms such as Space-Saving or HeavyKeeper find top K with bounded error.
- **Hybrid:** fast approximate rankings for "now", exact counts from a batch job over the raw events for daily and weekly charts (the lambda pattern). The batch result replaces the approximate one when ready.

### Deep dive 2: sliding windows from small buckets

<!-- anim: stream-windows -->

- Keep rankings for small tumbling windows (1 minute). A 1-hour sliding ranking is the merge of the last 60 minute rankings, recomputed each minute. In Redis this is `ZUNIONSTORE` over 60 keys.
- Merging top lists is approximate: an item that is 201st every minute but steady could be 50th for the hour and be missed. Keep many more candidates per bucket than K (for example 10 × K), or keep the per-minute count-min sketch too and re-score candidates against the summed sketches.
- Expire minute keys after the longest window they feed.

### Deep dive 3: skew, dimensions and abuse

<!-- anim: redis-leaderboard -->

- **Hot items:** one viral song can be 10% of events and overload one partition. Pre-aggregate in the ingest tier or in clients (send "song 17 × 42" per few seconds), or salt the hot key across partitions and combine later.
- **Dimensions:** compute per-country and per-genre rankings in the same aggregation by emitting a count per (dimension, item). Only maintain dimensions that are actually queried.
- **Abuse:** count a play once per user per item per window (a small per-user set or HyperLogLog for unique listeners), and filter bots in the batch path before results that matter (payouts, official charts).

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      E1[Events]:::client --> DB1[(UPDATE counts SET n = n + 1)]:::db
      DB1 --> Q1[ORDER BY n DESC LIMIT 10]:::svc
    end
    subgraph X100[100x]
      E2[Events]:::client --> K2[[Kafka partitions]]:::queue
      K2 --> A2[Aggregators with local counts]:::svc
      A2 --> M2[Merger]:::svc --> R2[(Redis rankings)]:::cache
      K2 --> L2[(Lake + batch exact)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Row-per-item counter updates | Thousands of events per second | Aggregate in memory per partition, flush per minute |
| Hot partition | One viral item | Pre-aggregate upstream, salt hot keys |
| Memory for counts | Hundreds of millions of items | Count-min sketch plus heavy-hitter heap |
| Sorting at read time | Many reads | Pre-computed sorted sets per window |
| Too many dimensions | Country × genre × window | Compute only queried combinations |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Approximate for short windows | Exact everywhere | Orders of magnitude cheaper; users can't tell |
| Exact batch for official charts | Trust the stream | Charts with money or press attached must be exact and fraud-filtered |
| Minute buckets merged into windows | Recount the whole window | Constant work per minute |
| Partition by item id | Random partitioning | Exact per-item counts in one place |
| Pre-computed rankings | Query raw counts per request | Millisecond reads |

## 9. Senior signals

- Separates the hard write path from the easy read path.
- Explains why partitioning by item makes local counts exact and how merging works.
- Knows count-min sketch and heavy-hitter algorithms, and when they are needed.
- Builds sliding windows from small buckets and names the merging error.
- Handles hot items and abuse explicitly.
- Uses a batch path for exact, auditable numbers.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify windows, dimensions, exactness, scale |
| 5 to 10 | Estimate events, items, memory per window |
| 10 to 15 | API and pre-computed read path |
| 15 to 25 | Streaming pipeline: Kafka, aggregators, merger, Redis |
| 25 to 32 | Exact vs approximate, sketches, heavy hitters |
| 32 to 40 | Sliding windows, skew, dimensions |
| 40 to 45 | Batch correction, abuse, trade-offs |

**Common mistakes:** one database counter per item updated per event; sorting all items on every read; claiming merged top lists are always exact; forgetting hot keys.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Top 10 | Plus windows | Plus dimensions, freshness, exactness needs |
| Estimation | None | Events per second | Plus item count and memory per window |
| Write path | DB counter | Queue + workers | Partitioned in-memory aggregation with checkpoints |
| Counting | Exact only | Mentions approximation | Sketch, heavy hitters, error bounds |
| Windows | Ignored | Tumbling | Sliding from buckets, merge error explained |
| Read path | Query on demand | Cache | Pre-computed sorted sets per window and dimension |
| Robustness | Ignored | Retries | Hot keys, late events, abuse filtering, batch correction |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Bloom filter and probabilistic structures](../../concepts/08-specialised/bloom-filter.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)

## References

- Cormode and Muthukrishnan, "An improved data stream summary: the count-min sketch and its applications". http://dimacs.rutgers.edu/~graham/pubs/papers/cm-full.pdf
- Redis documentation, "Sorted sets". https://redis.io/docs/latest/develop/data-types/sorted-sets/
- Apache Flink documentation, "Windows". https://nightlies.apache.org/flink/flink-docs-stable/docs/dev/datastream/operators/windows/
