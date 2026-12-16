# Design a time-series database

> Tier: Arch 50 · Difficulty: hard · Concepts: [time-series data](../../concepts/07-storage/time-series.md), [storage engines](../../concepts/02-databases/storage-engines.md), [write-ahead log](../../concepts/07-storage/wal.md), [sharding](../../concepts/03-distributing-data/sharding.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** build a Prometheus-, InfluxDB- or Monarch-style store that ingests millions of metric samples per second, keeps them compactly for months, and answers dashboard and alert queries over any time range in well under a second.

<!-- anim: tsdb-flow -->

## 1. Clarify requirements

**Functional**

- Write samples: (metric name, labels, timestamp, value).
- Query by label matchers and time range, with functions: rate, sum by label, percentiles from histograms, downsampled ranges.
- Alerting rules evaluated continuously; recording rules for precomputed aggregates.
- Retention: raw data 15 days, downsampled data 13 months.

**Non-functional**

- 10M active series, 1M samples per second ingest (multi-tenant).
- Dashboard queries p99 under 1 s; alert evaluation every 30 s for thousands of rules.
- Ingest must keep working when queries are heavy, and vice versa.
- Losing the last few seconds of samples on a crash is acceptable; losing hours is not.

**Out of scope:** logs and traces (separate systems), the visualisation UI.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Ingest | 1M samples per second × 16 B raw | 16 MB/s raw; about 1.4 MB/s compressed |
| Raw retention | 1M × 86,400 × 15 days × 1.4 B | About 1.8 TB compressed |
| Downsampled | 10M series × 5-minute points × 13 months | About 1.1 trillion points, a few TB |
| Active series memory | 10M × 4 KB in the head block | About 40 GB across ingesters |
| Index | 10M series × a few labels | Posting lists, a few GB |

<!-- anim: tsdb-card -->

## 3. API design

```text
POST /api/v1/write           remote-write protobuf batches: [{labels, samples:[{ts, value}]}]
GET  /api/v1/query           ?query=sum by (svc)(rate(http_requests_total[5m]))&time=…
GET  /api/v1/query_range     ?query=…&start=…&end=…&step=60s
GET  /api/v1/series          ?match[]=up{job="api"}
GET  /api/v1/labels/{name}/values
```

Clients batch writes; the query language works on series selected by labels, which is why the label index matters as much as the sample storage.

## 4. Data model

```mermaid
erDiagram
    SERIES {
        bigint series_id PK "hash of sorted label set"
        string labels "name=http_requests_total, svc=api, code=500"
    }
    POSTING {
        string label_pair PK "svc=api"
        string series_ids "sorted list"
    }
    CHUNK {
        bigint series_id PK
        bigint min_time PK
        bigint max_time
        bytes data "delta-of-delta timestamps, XOR values"
    }
    BLOCK {
        string block_id PK
        bigint min_time
        bigint max_time
        int resolution "raw, 5m, 1h"
        string tenant
    }
    SERIES ||--o{ CHUNK : stored_in
    BLOCK ||--o{ CHUNK : contains
```

Data is organised by **time first**: immutable blocks each cover a time window (2 hours raw, larger after compaction) and contain chunks per series plus their own label index. Deleting old data means deleting whole blocks.

## 5. High-level design

```mermaid
flowchart TB
    AG[Agents and scrapers]:::client --> DIS[Distributors<br/>validate, limits, hash series]:::svc
    DIS --> I1[Ingester 1<br/>WAL + head block]:::cache
    DIS --> I2[Ingester 2]:::cache
    DIS --> I3[Ingester 3]:::cache
    I1 -->|every 2 h| OBJ[(Object storage<br/>immutable blocks)]:::db
    I2 --> OBJ
    CMP[Compactor<br/>merge blocks, downsample, retention]:::svc --> OBJ
    Q[Query frontend<br/>split by time, cache results]:::svc --> QR[Queriers]:::svc
    QR --> I1
    QR --> SG[Store gateways<br/>block index + chunk cache]:::cache
    SG --> OBJ
    RULER[Ruler: alerts and recording rules]:::svc --> Q
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

### Ingest and query

```mermaid
sequenceDiagram
    participant A as Agent
    participant D as Distributor
    participant I as Ingesters (3 replicas)
    participant O as Object storage
    participant Q as Querier
    A->>D: batch of samples
    D->>I: send each series to its 3 ingesters
    I->>I: WAL append, add to in-memory chunk
    I-->>D: ok from 2 of 3
    D-->>A: ok
    I->>O: cut 2-hour block
    Q->>I: recent data for matching series
    Q->>O: older blocks via store gateway
    Q->>Q: merge, deduplicate replicas, compute
```

1. Distributors validate samples, enforce per-tenant limits, and hash each series to a set of ingesters (replication factor 3, consistent hashing).
2. Ingesters append to a WAL and to in-memory chunks per series; a quorum acknowledges the write.
3. Every two hours ingesters cut immutable compressed blocks into object storage; a compactor merges them, deduplicates replicas, downsamples and applies retention.
4. Queries are split by time: recent from ingesters, older from blocks through store gateways, with caching of results and chunks.
5. Failure path: an ingester crash replays its WAL; with replication the other replicas still serve recent data; object storage outages delay block uploads but not ingest.

## 6. Deep dives

### Deep dive 1: compression and the storage layout

<!-- anim: ts-compress -->

- Timestamps arrive at regular intervals, so delta-of-delta encoding makes most of them a single bit; values change slowly, so XOR with the previous value leaves mostly zeros (Gorilla). About 1.4 bytes per sample.
- Time-partitioned immutable blocks make retention a file delete and keep recent data hot.
- Columnar, sorted layouts (as in InfluxDB IOx or ClickHouse) suit wide analytics queries; per-series chunks suit monitoring queries.

### Deep dive 2: cardinality, the real limit

- Memory and index size grow with **active series**, not samples. A label with unbounded values (user id, request id, full URL) can multiply series by thousands overnight.
- Defences: per-tenant series limits enforced at distributors, relabelling rules to drop risky labels, and dashboards showing top cardinality contributors.
- Series churn (pods restarting with new names) creates many short-lived series; index compaction handles it.

### Deep dive 3: fast queries

<!-- anim: inv-index -->

- Label selection is an inverted index: intersect posting lists for each matcher.
- Query frontend splits long ranges by day, runs them in parallel, and caches results by step-aligned time ranges.
- Downsampled blocks (5 minute, 1 hour) serve long ranges; recording rules precompute expensive aggregates used by dashboards and alerts.
- Read and write paths are separate processes, so a heavy query can't stall ingestion.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Targets]:::client --> P1[One Prometheus with local disk]:::db
    end
    subgraph X100[100x]
      A2[Agents remote-write]:::client --> D2[Distributors]:::svc --> I2[Replicated ingesters]:::cache --> O2[(Object storage blocks)]:::db
      Q2[Query frontend + queriers + caches]:::svc --> O2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| One server's memory | Millions of series | Shard series across ingesters |
| Cardinality explosions | Bad labels | Limits, relabelling, alerts on growth |
| Long-range queries | Months of raw data | Downsampling, splitting, caching |
| Local disk retention | Months of data | Object storage blocks |
| Ingest vs query contention | Heavy dashboards | Separate read and write paths |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Time-partitioned immutable blocks | Mutable B-tree tables | Fast appends, cheap retention |
| Gorilla-style compression | General compression only | 10× smaller for regular metric data |
| Replicate in ingesters, dedupe at compaction | Single copy | Survive ingester loss without gaps |
| Object storage for history | Local disks | Cheap, durable, separates compute |
| Per-tenant limits | Unlimited labels | Protects the cluster from cardinality bombs |

## 9. Senior signals

- Explains why time-series data needs its own layout and compression.
- Identifies active-series cardinality as the main scaling limit.
- Separates ingest, storage and query, with object storage for history.
- Uses downsampling, recording rules and query splitting for speed.
- Handles replication and deduplication of samples.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify data model, queries, retention, scale |
| 5 to 10 | Estimate samples, storage, series memory |
| 10 to 15 | API and data model |
| 15 to 25 | Write path: distributors, ingesters, WAL, blocks |
| 25 to 33 | Compression, compaction, downsampling, retention |
| 33 to 40 | Query path: index, splitting, caching |
| 40 to 45 | Cardinality limits, multi-tenancy, trade-offs |

**Common mistakes:** storing samples in a general relational table with an index per row; ignoring cardinality; no downsampling for long ranges; queries and ingest on the same overloaded process.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store metrics | Plus queries | Plus retention tiers, alerting, scale |
| Estimation | None | Samples | Storage, series memory, index |
| Storage layout | Rows in SQL | Time partitions | Immutable blocks with per-series chunks |
| Compression | Ignored | Generic | Delta-of-delta and XOR, bytes per sample |
| Cardinality | Ignored | Mentioned | Limits, relabelling, churn handling |
| Query path | Scan | Index | Postings, splitting, caching, downsampling |
| Scaling | One node | Sharding | Distributors, replicated ingesters, object storage |

## 12. Concepts used

- [Time-series data](../../concepts/07-storage/time-series.md)
- [Storage engines](../../concepts/02-databases/storage-engines.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Pelkonen et al., "Gorilla: A Fast, Scalable, In-Memory Time Series Database", VLDB 2015. https://www.vldb.org/pvldb/vol8/p1816-teller.pdf
- Prometheus documentation, "Storage". https://prometheus.io/docs/prometheus/latest/storage/
- Adams et al., "Monarch: Google's Planet-Scale In-Memory Time Series Database", VLDB 2020. https://research.google/pubs/monarch-googles-planet-scale-in-memory-time-series-database/
- Grafana Mimir documentation, "Architecture". https://grafana.com/docs/mimir/latest/references/architecture/
