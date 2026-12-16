# Design trending topics

> Tier: More problems · Difficulty: medium · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [Kafka](../../concepts/05-async-events/kafka.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [caching](../../concepts/04-performance/caching.md), [time-series data](../../concepts/07-storage/time-series.md)

**In one line:** watch every new post, find topics (hashtags, names, phrases) whose activity is unusually high right now in each region, filter out spam and unsafe topics, and serve a fresh trending list to hundreds of millions of readers.

<!-- anim: tr-velocity -->

## 1. Clarify requirements

**Functional**

- Trending list per region (country, city) and globally; optionally personalised.
- Topics from hashtags, named entities and common phrases, merged across spellings.
- Each trend shows a rough post count and sample posts.
- Trust and safety: exclude spam, coordinated manipulation, and unsafe topics.

**Non-functional**

- 500M posts per day (peaks 30K per second); lists refreshed every minute.
- Reads: very high, all served from cache.
- Detect a breaking event within a few minutes.
- Robust to manipulation by a small number of accounts.

**Out of scope:** search, the full ranking of posts within a topic page.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Posts | 500M per day ÷ 86,400 | About 6K per second, 30K peak |
| Topic mentions | About 3 per post | 18K to 90K updates per second |
| Active topics | Millions per day, long tail | Count-min sketch or top-N per partition keeps memory bounded |
| Regions | 500 | 500 lists of 30, refreshed per minute: tiny output |

<!-- anim: est-calc -->

## 3. API design

```text
GET /v1/trends?region=IN-MH&limit=30   -> [{topic, display_name, approx_count, category}]
GET /v1/trends/{topic}/posts?region=...
Internal: post events in; trust and safety deny lists; region baselines
```

## 4. Data model

```mermaid
erDiagram
    TOPIC {
        string topic_id PK
        string display_name
        string variants
        string category
    }
    WINDOW_COUNT {
        string topic_id PK
        string region PK
        timestamp minute PK
        int mentions
        string distinct_authors_hll
    }
    BASELINE {
        string topic_id PK
        string region PK
        int hour_of_week PK
        float expected_rate
    }
    TREND_LIST {
        string region PK
        timestamp computed_at
        string topics
    }
    TOPIC ||--o{ WINDOW_COUNT : counted
    TOPIC ||--o{ BASELINE : expected
```

## 5. High-level design

```mermaid
flowchart TB
    P[Post service]:::client --> K[[Post events]]:::queue
    K --> X[Topic extraction and normalisation]:::svc --> K2[[Topic mentions by topic and region]]:::queue
    K2 --> W[Windowed counters with distinct-author sketches]:::svc
    W --> S[Scorer: current versus baseline, decay]:::svc
    B[(Baselines, rebuilt daily)]:::db --> S
    TS[Trust and safety filters]:::svc --> S
    S --> L[(Trend lists per region)]:::cache --> API[Trends API]:::svc --> R[Readers]:::client
    W --> H[(Counts history)]:::db --> B
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: tr-flow -->

### One minute of work

```mermaid
sequenceDiagram
    participant X as Extractor
    participant W as Counters
    participant S as Scorer
    participant L as Lists cache
    X->>W: topic, region, author
    W->>W: add to minute bucket and author sketch
    S->>W: read last 5 and 60 minutes per topic
    S->>S: score against baseline, apply filters
    S->>L: write top 30 per region
```

1. Each post is parsed into topics; variants (#MetroLine3, metro line 3) map to one topic id.
2. Mentions are partitioned by topic so each counter worker owns a set of topics, with per-region minute buckets and distinct-author sketches.
3. Every minute the scorer compares recent rates with the expected rate for this hour of the week, applies minimum volume, decay and safety filters, and picks the top topics per region.
4. Lists are written to a cache and served to all readers.
5. Failure path: if the pipeline lags, the API keeps serving the last list with its timestamp; if the lag grows past a few minutes, an alert fires and stale lists age out.

## 6. Deep dives

### Deep dive 1: scoring

- Velocity: count in the last N minutes divided by the baseline for this topic, region and hour.
- Acceleration catches early: the rate rising quickly now.
- Minimum volume and smoothing stop tiny topics from trending on noise; decay lets trends fade.

<!-- anim: stream-windows -->

### Deep dive 2: bounded memory over a long tail

- Most topics are mentioned once or twice; exact counters for all of them waste memory.
- Count-min sketches estimate counts in fixed memory; a heap keeps current candidates.
- Exact counts only for candidates that pass a threshold.

<!-- anim: topk-cms -->

### Deep dive 3: manipulation and safety

- Count distinct authors (HyperLogLog) rather than posts, and weigh by account trust.
- Detect bursts from new or coordinated accounts and suppress.
- Deny lists and human review for sensitive categories.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Batch query every 5 min]:::svc --> D1[(Posts DB)]:::db
    end
    subgraph X100[100x]
      K2[[Mentions by topic]]:::queue --> W2[Counter workers with sketches]:::svc --> S2[Scorers per region]:::svc --> C2[(Lists cache)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Querying the posts DB | Volume grows | Streaming counts |
| Hot topic partition | World event | Split hot topics across workers, merge counts |
| Memory for long tail | Millions of topics | Sketches and thresholds |
| Manipulation | Campaigns | Distinct authors, trust weighting, review |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Velocity versus baseline | Raw counts | Finds news, not daily habits |
| Approximate counts | Exact for all topics | Bounded memory |
| One-minute refresh | Real-time per post | Cheap and fast enough for readers |

## 9. Senior signals

- Defines trending as unusual relative to a baseline.
- Uses windows, sketches and distinct authors.
- Includes safety and manipulation defences.
- Serves cached lists; compute is separate from reads.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify regions, freshness, safety |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Extraction and windowed counting |
| 25 to 35 | Scoring and baselines |
| 35 to 45 | Manipulation, scaling, trade-offs |

**Common mistakes:** ranking by raw counts; counting posts instead of authors; exact counters for every topic; computing on read.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Top hashtags | Per region | Plus safety, freshness, merging variants |
| Counting | DB query | Stream counts | Windows per topic and region |
| Scoring | Raw count | Recent count | Versus baseline, minimum volume, decay |
| Memory | Unbounded | Pruning | Sketches with candidate heap |
| Manipulation | Ignored | Rate limits | Distinct authors, trust weights, review |
| Serving | Compute on read | Cache | Cached lists with timestamps |
| Scale | Ignored | Partitions | Hot topic splitting |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Time-series data](../../concepts/07-storage/time-series.md)

## References

- Redis documentation, "HyperLogLog". https://redis.io/docs/latest/develop/data-types/probabilistic/hyperloglogs/
