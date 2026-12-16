# Design an ML feature store

> Tier: Arch 75 · Difficulty: medium · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [storage types](../../concepts/07-storage/storage-types.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [time-series](../../concepts/07-storage/time-series.md)

**In one line:** a platform where teams define ML features once and get them computed consistently into two places: a historical offline store for building correct training sets, and a low-latency online store for serving predictions.

<!-- anim: fs-pit -->

## 1. Clarify requirements

**Functional**

- Register features as code: entity (user, item), source (table, stream), transformation, window, owner, freshness target.
- Materialise features in batch (daily or hourly) and from streams (seconds).
- Offline: build training sets by joining labels to feature values as of each label's timestamp (point-in-time correct).
- Online: get the latest feature vector for a list of entities in milliseconds.
- Discovery and reuse: search features, see lineage, owners, statistics and which models use them.

**Non-functional**

- Online reads: 1M feature vectors per second at peak, p99 under 10 ms.
- Offline: training sets of billions of rows built in hours.
- Freshness per feature, from daily to a few seconds.
- Training and serving values must match for the same entity and time.

**Out of scope:** model training and serving themselves, labelling tools.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Entities | 500M users + 50M items | 550M keys |
| Online data | 550M × 200 features × 8 bytes | About 900 GB, plus overhead: a sharded in-memory or SSD KV |
| Online reads | 1M vectors per second | Dozens of KV nodes with replicas |
| Offline history | 550M × 200 × 365 days × 8 bytes | About 300 TB a year, columnar files in object storage |
| Stream updates | 200K events per second | A few hundred thousand feature writes per second |

<!-- anim: row-vs-column -->

## 3. API design

```text
Definitions (in a repo, applied by CI):
feature_view user_activity:
  entity: user_id
  source: stream "orders"
  features: orders_30d = count(*) over 30 days, avg_basket_30d = avg(total) over 30 days
  freshness: 5 minutes
Online:
GET  /online?features=user_activity:orders_30d,item_stats:ctr_7d&entities=user_id:81,item_id:55
     -> {values, as_of timestamps}
Offline (SDK):
get_historical_features(entity_df: [user_id, event_ts, label], features=[...]) -> training dataframe
POST /materialize {feature_view, start, end}
```

## 4. Data model

```mermaid
erDiagram
    FEATURE_VIEW {
        string name PK
        string entity
        string source
        string transform
        string freshness_target
        string owner
        int version
    }
    OFFLINE_ROW {
        string entity_key PK
        timestamp event_ts PK
        timestamp created_ts
        blob values "columnar files"
    }
    ONLINE_ROW {
        string entity_key PK
        string feature_view PK
        blob values
        timestamp as_of
    }
    MODEL_USAGE {
        string model PK
        string feature_view PK
        int version
    }
    FEATURE_VIEW ||--o{ OFFLINE_ROW : "history"
    FEATURE_VIEW ||--o{ ONLINE_ROW : "latest"
    FEATURE_VIEW ||--o{ MODEL_USAGE : "used by"
```

## 5. High-level design

```mermaid
flowchart TB
    REG[Feature registry<br/>definitions, lineage]:::client --> ORC[Materialisation orchestrator]:::svc
    WH[(Warehouse tables)]:::db --> BJ[Batch jobs]:::svc
    EV[[Event streams]]:::queue --> SJ[Stream jobs]:::svc
    ORC --> BJ
    ORC --> SJ
    BJ --> OFF[(Offline store<br/>Parquet in object storage)]:::db
    SJ --> OFF
    BJ --> ON[(Online store<br/>sharded KV)]:::cache
    SJ --> ON
    OFF --> TS[Training set builder<br/>point-in-time join]:::svc --> TRN[Training jobs]:::svc
    SRV[Model serving]:::client --> API[Online feature API]:::edge --> ON
    MON[Freshness and drift monitors]:::svc --> ON
    MON --> OFF
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: fs-flow -->

### Building a training set

```mermaid
sequenceDiagram
    participant U as Data scientist
    participant B as Training set builder
    participant O as Offline store
    U->>B: labels with user_id and event_ts, features list
    B->>O: scan feature history for those users
    B->>B: for each label, take latest value with ts at or before event_ts
    B->>B: drop values newer than event_ts minus freshness lag
    B-->>U: training table with feature versions recorded
```

1. Teams write feature definitions in a repository; CI validates and registers them, so definitions are reviewed and versioned like code.
2. The orchestrator runs batch jobs on warehouse data and stream jobs on events. Both write timestamped values to the offline store and latest values to the online store.
3. Training sets come from a point-in-time join, so a label never sees a value computed after it happened.
4. Model serving calls the online API with entity keys and gets a feature vector in a few milliseconds.
5. Monitors compare freshness to each feature's target and compare online and offline value distributions.
6. Failure path: if a stream job lags, online values go stale; the API returns the as-of time so serving can fall back to defaults, and an alert fires on the feature's owner.

## 6. Deep dives

### Deep dive 1: point-in-time correctness

- For each label row (entity, timestamp), fetch the most recent feature value whose timestamp is at or before the label time. This is an "as-of" join.
- Account for availability lag: a daily batch value for Monday may only land Tuesday at 03:00. Use the time the value became available, not just the time it describes, or training will see values serving never had.
- Implementation: sort both sides by entity and time and merge, partitioned by entity; or use a warehouse's ASOF JOIN where available.
- Without this, models leak the future and look great offline but disappoint online (the visual at the top).

### Deep dive 2: one definition, two engines

- Training-serving skew happens when training uses SQL in the warehouse but serving re-implements the logic in a service. Define the transformation once and compile it to batch and stream jobs, or compute on the stream and backfill from the same code.
- Windowed aggregations (orders in 30 days) on streams need state: sliding windows built from small buckets (for example per-hour partial counts) so that old events can be subtracted efficiently.
- On-demand features (computed at request time from request data, like distance between user and store) are defined in the same registry and run in the serving path.

<!-- anim: stream-windows -->

### Deep dive 3: the online store

- Key design: entity key plus feature view, value as a packed vector, so one read returns many features. Batch reads for many entities per request.
- Storage: in-memory KV (Redis-like) for the hottest, low-latency features; SSD-based KV (Cassandra or DynamoDB style) for large volumes. TTLs drop values for inactive entities.
- Writes from batch materialisation are huge bursts: load by writing a new table version and switching atomically, or throttle writes to protect read latency.
- Multi-region: replicate the online store near serving; offline stays central.

<!-- anim: hash-ring -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      N1[Notebook SQL per model]:::client --> W1[(Warehouse)]:::db
      S1[Service recomputes features]:::svc --> P1[(App DB)]:::db
    end
    subgraph X100[100x]
      R2[Registry]:::client --> B2[Batch and stream materialisation]:::svc
      B2 --> O2[(Columnar offline store)]:::db
      B2 --> K2[(Sharded online KV, replicated per region)]:::cache
      M2[Model serving]:::client --> K2
      O2 --> T2[Point-in-time training sets]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Online read latency | Many features, many entities | Packed vectors per view, batched multi-get, in-memory tier |
| Bulk loads | Daily materialisation of 500M keys | Versioned table swap, write throttling |
| Point-in-time joins | Billions of label rows | Partition by entity, sorted merge, sampling |
| Stream state | Long windows | Bucketed aggregates, checkpointed state |
| Feature sprawl | Thousands of features | Registry, ownership, usage tracking, deprecation |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Two stores (offline and online) | One store for both | Access patterns differ: scans versus point reads |
| Definitions as code | UI-defined features | Review, versioning, reproducibility |
| Point-in-time joins with availability lag | Join on event time only | Matches what serving really knew |
| Latest-only online | Full history online | Cost; history lives offline |
| Defaults on stale or missing | Fail the prediction | Availability of the product |

## 9. Senior signals

- Explains label leakage and point-in-time joins, including availability lag.
- Names training-serving skew and solves it with a single definition.
- Separates offline and online stores by access pattern, with sizing.
- Designs stream windows with bucketed state.
- Adds freshness monitoring and drift checks per feature.
- Thinks about governance: owners, lineage, reuse, deprecation.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify users (data scientists, serving), freshness, scale |
| 5 to 10 | Estimate online and offline sizes and reads |
| 10 to 15 | Definition API, online and offline APIs, data model |
| 15 to 25 | Materialisation and the two stores |
| 25 to 33 | Point-in-time joins and skew |
| 33 to 40 | Online store design and monitoring |
| 40 to 45 | Scaling and trade-offs |

**Common mistakes:** one store for everything; joining on latest values; separate code for training and serving; no freshness monitoring; ignoring bulk-load impact on reads.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store features | Plus online serving | Plus point-in-time training, freshness, discovery |
| Architecture | One DB | Two stores | Two stores fed by one definition, batch and stream |
| Correctness | Latest value joins | Event-time joins | As-of joins with availability lag |
| Online store | Any DB | KV | Packed vectors, batching, tiers, bulk-load strategy |
| Streaming | Ignored | Stream writes | Windowed state with buckets and checkpoints |
| Operations | Ignored | Alerts | Freshness and drift monitors, lineage, owners |
| Scaling | Ignored | Sharding | Sizing, regional replicas, partitioned joins |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Time-series data](../../concepts/07-storage/time-series.md)

## References

- Feast documentation, "Point-in-time joins". https://docs.feast.dev/getting-started/concepts/point-in-time-joins
- Uber Engineering, "Meet Michelangelo: Uber's Machine Learning Platform". https://www.uber.com/blog/michelangelo-machine-learning-platform/
