# Time-series storage

> Module 7: Storage internals · Depth: standard · Used in: metrics monitoring, IoT sensors, stock prices, ad click aggregation, ride sharing (location history), observability

**In one line:** time-series databases are built for a flood of small, timestamped, append-only writes and for queries over time ranges, using time-partitioned storage, heavy compression and automatic downsampling.

<!-- anim: ts-compress -->

## 1. The problem it solves

A monitoring system for 10,000 servers, each reporting 500 metrics every 10 seconds, receives 500,000 data points per second, about 43 billion a day. Each point is tiny (a timestamp and a number), almost never updated, and queried by time range ("CPU for host 7 over the last hour", "p99 latency for the checkout service this week"). A general-purpose database would struggle with the write rate, waste space on per-row overhead, and slowly scan huge indexes. Time-series databases are shaped around exactly this workload.

## 2. Intuition

Think of a weather station's notebook. Each page covers one day, entries are always added at the bottom, and you never go back to change yesterday's temperature. Because readings change slowly, you can write "same as before" or "+0.1" instead of the full number. After a month, you only keep the hourly averages; after a year, the daily ones. And to answer "how hot was last Tuesday", you go straight to Tuesday's page.

## 3. How it works

### Data model

- A **series** is identified by a metric name plus labels (tags): `http_requests_total{service="checkout", region="eu", status="500"}`.
- Each series holds **points**: (timestamp, value). Values are usually floats; some systems allow several fields per point.
- **Cardinality** is the number of distinct series. It is the main scaling limit: a label with a user id or request id creates millions of series and can bring the database down.

### Storage

- **Time-partitioned blocks:** data is grouped into blocks per time range (for example 2 hours in Prometheus, or per day). Recent blocks are in memory and a write-ahead log; older blocks are immutable files on disk. Deleting old data means dropping whole blocks, which is instant.
- **Columnar, per-series chunks:** points of one series are stored together, so a range query reads one contiguous chunk.
- **Compression** (as in Facebook's Gorilla paper): timestamps stored as delta of delta, so a regular interval costs about 1 bit; values XORed with the previous value, so an unchanged value costs 1 bit. Typical result: about 1.4 bytes per point instead of 16.
- **Inverted index on labels:** maps each label value to the series that have it, so `service="checkout" AND status="500"` finds matching series quickly.
- **Downsampling and retention:** keep raw data for days, 1-minute rollups (min, max, sum, count) for months, 1-hour rollups for years.

### Diagram

```mermaid
flowchart TB
    AG[Agents and exporters<br/>on every host]:::client -->|push or scrape every 10 s| ING[Ingesters<br/>sharded by series hash]:::svc
    ING --> WAL[(WAL)]:::db
    ING --> HEAD[In-memory head block<br/>last 2 hours]:::cache
    HEAD -->|compact every 2 h| BLK[(Immutable blocks<br/>compressed chunks + label index)]:::db
    BLK -->|upload| OS[(Object storage<br/>long-term)]:::db
    OS --> DS[Downsampler<br/>1-minute and 1-hour rollups]:::svc --> OS
    Q[Query engine<br/>PromQL or SQL]:::svc --> HEAD
    Q --> OS
    DASH[Dashboards and alerts]:::client --> Q
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

### Workflow: a dashboard query

```mermaid
sequenceDiagram
    participant D as Dashboard
    participant Q as Query engine
    participant I as Label index
    participant S as Storage blocks
    D->>Q: p99 latency, service checkout, last 7 days, 5-minute steps
    Q->>I: series with service = checkout and metric = latency
    I-->>Q: 240 series ids
    Q->>S: read 1-minute rollups for 7 days, raw data for the last 2 hours
    S-->>Q: compressed chunks
    Q->>Q: decompress, aggregate per 5-minute step
    Q-->>D: 2016 points per line
```

## 4. Variants and trade-offs

| System | Approach | Notes |
| --- | --- | --- |
| Prometheus | Pull (scrape), local storage, 2-hour blocks | Simple and very popular; single node; long-term storage via Thanos, Cortex or Mimir |
| InfluxDB | Push, its own storage engine | Tags and fields; SQL-like and Flux queries |
| TimescaleDB | Extension of PostgreSQL with time-partitioned tables | Full SQL and joins with business data |
| ClickHouse | Columnar OLAP database | Excellent for high-cardinality events and logs |
| Facebook Gorilla, Uber M3 | In-memory or distributed metrics stores | Built for huge scale |

| Choice | Trade-off |
| --- | --- |
| Pull vs push | Pull: the server controls the rate and knows when a target is down. Push: works for short-lived jobs and behind firewalls. |
| Raw retention length | Longer raw retention gives detail for investigations but costs storage; rollups lose detail such as exact percentiles. |
| High-cardinality labels | Rich filtering vs memory and index explosion. Put request ids in logs or traces, not metric labels. |
| Pre-aggregated vs raw events | Pre-aggregated metrics are cheap but fixed; raw events (in an OLAP store) allow any later question at higher cost. |

## 5. In the interview

**When to bring it up:** metrics and monitoring, IoT, stock tickers, or any "store values over time and query by time range" requirement. Do the estimate first: series count × points per second × bytes per point.

**30-second explanation:** "Agents push metrics to ingesters sharded by series hash. Each ingester writes a WAL and keeps the last two hours in memory, then compacts to compressed immutable blocks in object storage, about 1.4 bytes per point using delta-of-delta and XOR encoding. A label index finds series. We keep raw data for 15 days, 1-minute rollups for 13 months, and limit label cardinality per metric."

**Follow-ups interviewers ask:**

- How do you handle high cardinality? (Limits per metric, reject or drop labels like user id, move per-request data to logs or traces.)
- How do you compute p99 over a week after downsampling? (Store histograms or sketches in rollups, not averages; percentiles of averages are wrong.)
- How do you delete old data? (Drop whole time blocks.)

## 6. Practice

<details><summary>Q1. Estimate storage for 2 million active series, one point every 15 seconds, kept raw for 30 days.</summary>

Points per second: 2,000,000 ÷ 15 ≈ 133,000. Per day: 133,000 × 86,400 ≈ 11.5 billion points. For 30 days: about 345 billion points. At about 1.4 bytes per point compressed, that is roughly 480 GB, plus index and overhead, so plan for under 1 TB per replica. Uncompressed at 16 bytes per point it would be about 5.5 TB, which shows why time-series compression matters.

</details>

<details><summary>Q2. A developer adds a `user_id` label to a request latency metric and the metrics cluster falls over. Explain and fix.</summary>

Each distinct label combination is a new series. With millions of users, the metric goes from a few hundred series to millions, each needing memory in the head block, index entries and its own chunks. Memory and index size explode. Remove the label and enforce per-metric cardinality limits at ingestion. If per-user latency is needed, record it in logs or traces (sampled), or in an OLAP store built for high-cardinality events, and keep metrics for aggregated views.

</details>

## 7. Related

- Concepts: [Write-ahead log](wal.md), [Storage engines: B-tree vs LSM tree](../02-databases/storage-engines.md), [OLTP vs OLAP](../02-databases/oltp-vs-olap.md), [Stream processing](../05-async-events/stream-processing.md), observability
- Problems: metrics monitoring and alerting, ad click aggregation, stock exchange market data, IoT platform

## References

- Pelkonen et al., "Gorilla: A Fast, Scalable, In-Memory Time Series Database", VLDB 2015. https://www.vldb.org/pvldb/vol8/p1816-teller.pdf
- Prometheus documentation, "Storage". https://prometheus.io/docs/prometheus/latest/storage/
- Prometheus documentation, "Metric and label naming" (cardinality guidance). https://prometheus.io/docs/practices/naming/
- TimescaleDB documentation, "Hypertables". https://docs.timescale.com/use-timescale/latest/hypertables/
- Uber Engineering, "M3: Uber's Open Source, Large-scale Metrics Platform for Prometheus". https://www.uber.com/blog/m3/
