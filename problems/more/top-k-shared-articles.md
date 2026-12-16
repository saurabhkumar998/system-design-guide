# Design top-K most shared articles

> Tier: More problems · Difficulty: medium · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [Kafka](../../concepts/05-async-events/kafka.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [caching](../../concepts/04-performance/caching.md)

**In one line:** count share events for every article and show the most shared articles over the last hour, day and week (overall and per section), updated every minute, without letting a few accounts game the list.

<!-- anim: tka-dedupe -->

## 1. Clarify requirements

**Functional**

- Record shares from the site, apps and share buttons (to social networks, messaging, email).
- Top 100 articles by shares for the last 1 hour, 24 hours and 7 days; filters by section and country.
- Article pages show their own share count.

**Non-functional**

- 20K share events per second at peak; lists fresh within a minute; counts accurate within about 1%.
- Lists served from cache to many readers.
- Robust to duplicate events and repeated sharing by the same user.

**Out of scope:** recommendation feed, analytics dashboards for editors (mention as a follow-on).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Share events | 300M per day | About 3.5K per second, 20K peak |
| Articles with shares per week | 2M | Minute buckets only for active articles |
| Buckets | 2M × 60 minute buckets per hour (sparse) | Roll minutes into hours, hours into days |
| Lists | 3 windows × 20 sections × 50 countries | 3,000 small lists, cached |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/shares  {article_id, channel, user_id?, client_event_id}
GET  /v1/top?window=24h&section=tech&country=IN&limit=50
GET  /v1/articles/{id}/shares  -> {total, last_24h}
```

## 4. Data model

```mermaid
erDiagram
    SHARE_EVENT {
        string event_id PK
        string article_id
        string user_id
        string channel
        timestamp at
    }
    BUCKET {
        string article_id PK
        string granularity PK "minute, hour, day"
        timestamp start PK
        int shares
        string distinct_users_hll
    }
    TOP_LIST {
        string window PK
        string section PK
        string country PK
        timestamp computed_at
        string ranked_ids
    }
    SHARE_EVENT }o--|| BUCKET : rolled_into
```

## 5. High-level design

```mermaid
flowchart TB
    C[Share buttons and apps]:::client --> I[Ingest API]:::edge --> K[[Share events by article]]:::queue
    K --> A[Aggregators: minute buckets, distinct users]:::svc --> BS[(Bucket store)]:::db
    BS --> T[Top-K builders per window]:::svc --> L[(Top lists cache)]:::cache --> API[Top API]:::svc
    K --> DW[(Warehouse for analysis)]:::db
    BS --> AC[Article counters]:::cache
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: tka-flow -->

### Building the 24-hour list

```mermaid
sequenceDiagram
    participant A as Aggregators
    participant B as Bucket store
    participant T as Top-K builder
    participant L as Lists cache
    A->>B: flush minute buckets
    T->>B: sum last 24 hour buckets per article
    T->>T: local top K per partition
    T->>T: merge local lists
    T->>L: write top 100 per section and country
```

1. Ingest deduplicates by client event id and publishes events partitioned by article.
2. Aggregators keep per-article minute buckets (count plus distinct-user sketch) and flush them; minute buckets roll up into hours and days.
3. Top-K builders sum the buckets for each window, take a local top K per partition, and merge the small local lists into a global one.
4. Lists for each window, section and country are cached and served.
5. Failure path: aggregators commit stream offsets only after flushing buckets, so a crash replays a minute of events; bucket writes are idempotent (set the bucket value for a minute rather than adding to it).

## 6. Deep dives

### Deep dive 1: sliding windows from buckets

- A 24-hour window is the sum of 24 hour buckets (plus the current partial hour from minute buckets).
- A 7-day window uses day buckets; precision is enough for a "most shared" list.
- Old buckets expire with a TTL.

<!-- anim: stream-windows -->

### Deep dive 2: exact versus approximate

- Per-article counts are small enough to keep exactly for active articles.
- If the article space explodes (user-generated links), use a count-min sketch with a heap of candidates and confirm the top with exact counts.

<!-- anim: topk-cms -->

### Deep dive 3: fairness and duplicates

- Deduplicate events by id (retries); count distinct users per article per window for ranking.
- Weigh shares by channel if product wants (a share to a group might count more than a copy link).
- Bot detection removes accounts with abnormal patterns.

<!-- anim: idempotent-retry -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> D1[(SQL GROUP BY on shares)]:::db
    end
    subgraph X100[100x]
      K2[[Events by article]]:::queue --> A2[Aggregators]:::svc --> B2[(Bucket store)]:::db --> T2[Top-K builders]:::svc --> C2[(Cache)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| GROUP BY over raw events | Millions of events per hour | Pre-aggregated buckets |
| Viral article hot partition | One story shared everywhere | Pre-aggregate in the ingest tier, split hot keys |
| Many list variants | Sections × countries × windows | Compute together in one pass per window |
| Gaming | Bots | Distinct users, bot filtering |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Buckets rolled up | Raw event scans | Cheap windows of any length |
| Lists every minute | Real-time per event | Readers do not need sub-minute freshness |
| Distinct users | Raw shares | Fair, hard to game |

## 9. Senior signals

- Uses tiered buckets to serve several windows cheaply.
- Merges local top-K lists instead of centralising all counts.
- Handles duplicates and replay idempotently.
- Thinks about gaming and hot keys.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify windows, filters, freshness |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Ingest and bucket aggregation |
| 25 to 35 | Top-K per window and merging |
| 35 to 45 | Duplicates, gaming, scaling, trade-offs |

**Common mistakes:** a SQL GROUP BY over raw events on every request; one global counter map on one machine; counting retries twice.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Top shared | Plus windows | Plus filters, freshness, fairness |
| Ingest | Direct DB write | Queue | Partitioned stream with dedupe |
| Windows | Scan raw | Fixed buckets | Tiered minute, hour, day buckets |
| Top K | Sort all | Heap | Local top K merged, sketches if needed |
| Correctness | Ignored | At least once | Idempotent bucket writes, dedupe ids |
| Fairness | Raw count | Rate limits | Distinct users, bot filtering |
| Serving | Query on read | Cache | Precomputed lists per filter |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Caching](../../concepts/04-performance/caching.md)
