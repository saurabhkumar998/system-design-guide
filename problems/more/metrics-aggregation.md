# Design a metrics aggregation system

> Tier: More problems · Difficulty: medium · Concepts: [time-series data](../../concepts/07-storage/time-series.md), [observability](../../concepts/08-specialised/observability.md), [Kafka](../../concepts/05-async-events/kafka.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [sharding](../../concepts/03-distributing-data/sharding.md)

**In one line:** collect counters, gauges and latency histograms from hundreds of thousands of servers every 10 seconds, store them compactly, roll them up over hosts and time, and answer dashboard and alert queries in under a second.

<!-- anim: ma-pct -->

## 1. Clarify requirements

**Functional**

- Metric types: counters, gauges, histograms (for latency percentiles), with labels (service, host, route, region).
- Queries: rate, sum, average, percentiles over time ranges, grouped by labels.
- Alert rules evaluated every minute.
- Retention: 10-second data for 15 days, 1-minute for 90 days, 1-hour for 2 years.

**Non-functional**

- 200K hosts × 500 series each = 100M active series; one point per series every 10 s → 10M points per second.
- Dashboards under 1 second for common queries; alerts must keep working during incidents (when load is highest).
- Losing a few points is acceptable; losing a region's metrics is not.

**Out of scope:** logs and traces (see log aggregation and distributed tracing designs).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Points | 100M series ÷ 10 s | 10M points per second |
| Raw size | 10M × 16 bytes | 160 MB per second before compression |
| Compressed | About 1.5 bytes per point with delta-of-delta and XOR | About 15 MB per second, 1.3 TB per day |
| Series index | 100M series × 200 bytes of labels | About 20 GB, kept in memory across shards |

<!-- anim: ts-compress -->

## 3. API design

```text
Push: POST /v1/write  [{series: {name, labels}, points: [[ts, value]], type}]
Pull: agents scrape /metrics from each service every 10 s
Query: GET /v1/query?expr=histogram_quantile(0.99, sum by (route) (rate(http_latency_bucket[5m])))&start=...&end=...&step=60s
Alerts: PUT /v1/rules  {expr, for: "5m", severity, route_to}
```

## 4. Data model

```mermaid
erDiagram
    SERIES {
        bigint series_id PK
        string metric_name
        string labels
        string type
    }
    CHUNK {
        bigint series_id PK
        timestamp start PK
        string resolution PK "10s, 1m, 1h"
        string compressed_points
    }
    LABEL_INDEX {
        string label_pair PK "name=value"
        string series_ids "posting list"
    }
    SERIES ||--o{ CHUNK : stores
    LABEL_INDEX }o--o{ SERIES : finds
```

## 5. High-level design

```mermaid
flowchart TB
    S[Services with metrics library]:::client --> AG[Host agents: aggregate 10 s]:::svc --> K[[Ingest stream, sharded by series]]:::queue
    K --> ING[Ingesters: in-memory recent chunks]:::svc --> OBJ[(Long-term chunks in object storage)]:::db
    K --> RU[Rollup jobs: 1 min, 1 h]:::svc --> OBJ
    ING --> IDX[(Label index)]:::cache
    Q[Query engine]:::svc --> ING
    Q --> OBJ
    Q --> IDX
    AL[Alert evaluators]:::svc --> Q
    D[Dashboards]:::client --> Q
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: ma-flow -->

### A dashboard query

```mermaid
sequenceDiagram
    participant D as Dashboard
    participant Q as Query engine
    participant I as Label index
    participant G as Ingesters
    participant O as Object storage
    D->>Q: p99 latency by route, last 6 hours
    Q->>I: series where service is checkout
    I-->>Q: 4000 series ids
    Q->>G: last 2 hours from memory
    Q->>O: older hours from 1 minute rollups
    Q->>Q: merge histograms, compute p99 per route
    Q-->>D: 12 lines
```

1. Libraries keep in-process counters and histograms; agents send them every 10 seconds.
2. The ingest stream is sharded by series id so each ingester owns a set of series and builds compressed chunks in memory.
3. Full chunks (for example 2 hours) are flushed to object storage; rollup jobs write 1-minute and 1-hour versions.
4. The label index maps label pairs to series ids so a query finds its series quickly.
5. Queries read recent data from ingesters and older data from storage, choosing the coarsest resolution that fits.
6. Failure path: each series is written to two or three ingesters; if one dies, queries use the replicas and the stream replays its unflushed data.

## 6. Deep dives

### Deep dive 1: compression and storage

- Timestamps at regular intervals compress to almost nothing with delta-of-delta; values with XOR encoding.
- Chunks are immutable once flushed; compaction merges small blocks.

<!-- anim: tsdb-flow -->

### Deep dive 2: cardinality

- Each unique label combination is a series; a label like user_id creates millions and breaks the index.
- Enforce limits per metric and per tenant; reject or drop high-cardinality labels at ingest.

<!-- anim: tsdb-card -->

### Deep dive 3: correct aggregation

- Counters: compute rates per series (handling resets), then sum.
- Percentiles: merge histograms, never average percentiles.
- Rollups store sum, count, min, max and histogram buckets so later queries stay correct.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[One metrics server]:::svc --> D1[(Local disk)]:::db
    end
    subgraph X100[100x]
      K2[[Sharded stream]]:::queue --> I2[Replicated ingesters]:::svc --> O2[(Object storage)]:::db
      Q2[Query frontends with caching]:::svc --> I2
      Q2 --> O2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Cardinality explosion | Bad label in a deploy | Limits and rejection at ingest |
| Heavy queries | Months at 10 s resolution | Rollups, query splitting by time, result caching |
| Ingest spikes | Incidents, autoscaling | Stream buffer, agents aggregate locally |
| Alerts during overload | Big outage | Separate alert evaluators with priority |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Histograms | Per-host percentiles | Mergeable, correct percentiles |
| Object storage for history | Local disks only | Cheap, durable, unlimited |
| Downsampling | Keep 10 s forever | Storage and query speed |

## 9. Senior signals

- Sizes series count and points per second.
- Knows percentiles need histograms and counters need rate-then-sum.
- Controls cardinality.
- Separates recent in-memory data from long-term chunks.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify metric types, retention, query needs |
| 5 to 10 | Estimate series and points |
| 10 to 15 | API and data model |
| 15 to 25 | Ingest, sharding, chunks |
| 25 to 35 | Query path, rollups, correct aggregation |
| 35 to 45 | Cardinality, alerts, scaling, trade-offs |

**Common mistakes:** averaging percentiles; one row per point in a SQL table; no cardinality limits; alerts sharing capacity with heavy dashboards.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store numbers | Plus queries | Plus retention, alerts, types |
| Estimates | None | Points per second | Series, storage after compression |
| Storage | SQL rows | Time-series DB | Compressed chunks, object storage, rollups |
| Aggregation | Average everything | Sum | Rate-then-sum, histogram merges |
| Cardinality | Ignored | Mentioned | Limits and enforcement |
| Query | Scan | Index | Label index, resolution choice, caching |
| Reliability | One server | Replicas | Replicated ingesters, separate alerting |

## 12. Concepts used

- [Time-series data](../../concepts/07-storage/time-series.md)
- [Observability](../../concepts/08-specialised/observability.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)

## References

- Prometheus documentation, "Histograms and summaries". https://prometheus.io/docs/practices/histograms/
