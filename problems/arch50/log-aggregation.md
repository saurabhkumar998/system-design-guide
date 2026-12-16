# Design a log aggregation system

> Tier: Arch 50 · Difficulty: medium to hard · Concepts: [observability](../../concepts/08-specialised/observability.md), [Kafka](../../concepts/05-async-events/kafka.md), [inverted index](../../concepts/08-specialised/search-inverted-index.md), [storage types](../../concepts/07-storage/storage-types.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md)

**In one line:** collect logs from every server and container, keep them searchable within seconds for debugging, and keep them cheaply for months, at a cost the company can afford.

<!-- anim: la-calc -->

## 1. Clarify requirements

**Functional**

- Collect logs from containers, VMs and managed services, with metadata (service, host, pod, region, trace id).
- Search by time range, labels and free text; live tail for a service.
- Alerts on log patterns ("more than 100 payment errors in 5 minutes").
- Retention tiers: searchable for 7 to 30 days, archived for a year or more.
- Access control per team; redact secrets and personal data.

**Non-functional**

- Ingest several GB per second at peak, with spikes of 10x during incidents.
- Logs searchable within about 10 seconds of being written.
- Never slow down or crash the applications that log.
- Lose as little as possible, but logs are not financial records: bounded loss under extreme overload is acceptable if it is visible.
- Cost per GB is a first-class requirement.

**Out of scope:** metrics and traces (see [distributed tracing](../arch25/distributed-tracing.md) and [time-series database](time-series-database.md)), security analytics.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Sources | 5,000 instances × 50 lines per second | 250K lines per second |
| Volume | 250K × 400 bytes | 100 MB/s, about 8.6 TB a day raw |
| Compressed | About 8 to 10x for text logs | About 1 TB a day |
| Searchable tier | 7 days, replicated, plus index | 10 to 20 TB on fast disks |
| Archive | 1 year in object storage | About 365 TB compressed |
| Queries | 500 engineers, bursts during incidents | Low QPS but each query scans a lot |

<!-- anim: storage-kinds -->

Writes dominate and reads are rare but heavy. That makes the indexing choice, how much to index at write time versus scan at read time, the central design decision.

## 3. API design

```text
Ingest (agents):
POST /ingest   Content-Encoding: zstd
     [{ts, labels: {service, env, pod, level}, message, trace_id}]   -> 202 | 429 retry-after
Query:
GET  /query?q={service="checkout",level="error"} |= "timeout"&from=-15m&limit=500
GET  /tail?q={service="checkout"}           (WebSocket stream)
POST /alerts  {query, window: 5m, threshold: 100, notify: "pagerduty:payments"}
```

## 4. Data model

```mermaid
erDiagram
    STREAM {
        string stream_id PK "hash of label set"
        string labels "service, env, pod, level"
        string tenant
    }
    CHUNK {
        string chunk_id PK
        string stream_id FK
        timestamp min_ts
        timestamp max_ts
        string object_key "compressed block in S3"
        int lines
    }
    LABEL_INDEX {
        string label_pair PK "service=checkout"
        string stream_ids
        date day PK
    }
    ALERT_RULE {
        string rule_id PK
        string query
        string window
        int threshold
        string notify
    }
    STREAM ||--o{ CHUNK : "stored as"
    LABEL_INDEX }o--o{ STREAM : points_to
```

This is the label-indexed design (in the style of Loki): small index of labels to streams, large compressed chunks scanned at query time. The full-text design (in the style of Elasticsearch) instead keeps an inverted index of every word per time-based index. Section 6 compares them.

## 5. High-level design

```mermaid
flowchart TB
    APP[Apps write to stdout or files]:::client --> AG[Node agents<br/>tail, parse, redact, batch]:::edge
    AG --> GW[Ingest gateway<br/>auth, quotas per tenant]:::svc
    GW --> K[[Kafka<br/>buffer for spikes]]:::queue
    K --> IX[Ingesters / indexers<br/>build chunks and index]:::svc
    IX --> HOT[(Hot tier<br/>recent chunks, index)]:::cache
    IX --> OBJ[(Object storage<br/>compressed chunks)]:::db
    K --> AL[Streaming alert evaluator]:::svc
    Q[Query frontend<br/>split by time, cache results]:::svc --> QR[Queriers]:::svc
    QR --> HOT
    QR --> OBJ
    U[Engineers and dashboards]:::client --> Q
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: la-flow -->

### A search during an incident

```mermaid
sequenceDiagram
    participant E as Engineer
    participant F as Query frontend
    participant Q as Queriers
    participant I as Label index
    participant S as Chunks (hot and S3)
    E->>F: checkout errors containing timeout, last 1 hour
    F->>F: split into 12 five-minute sub-queries
    F->>Q: run sub-queries in parallel
    Q->>I: streams with service checkout and level error
    I-->>Q: 40 streams, 300 chunks
    Q->>S: fetch chunks, decompress, grep timeout
    S-->>Q: matching lines
    Q-->>F: partial results
    F-->>E: merged, newest first
```

1. Agents on each node tail logs, add labels, redact known secret patterns, batch and compress, and retry with backoff.
2. The gateway enforces per-tenant rate limits and writes to Kafka, which absorbs spikes.
3. Ingesters group lines by stream (unique label set), build compressed chunks of a few MB, keep recent ones in memory for live queries, and flush to object storage with an index entry.
4. Queries are split by time, fanned out to queriers, filtered by labels via the index, then scanned in parallel.
5. Failure path: if ingesters fall behind, Kafka lag grows but apps are unaffected; if Kafka is full or a tenant exceeds quota, the gateway returns 429 and agents buffer to local disk, then drop and count DEBUG lines first.

## 6. Deep dives

### Deep dive 1: index everything or index labels

<!-- anim: inv-index -->

| | Full-text inverted index | Label index + scan |
| --- | --- | --- |
| Write cost | High: tokenise every line, index size near data size | Low: index only label sets |
| Storage | Fast disks, replicated | Mostly object storage |
| Query: rare word over 7 days | Fast | Slow: must scan every chunk of matching streams |
| Query: one service, last 15 minutes | Fast | Fast |
| Cost at 1 TB a day | High | Several times cheaper |

Most debugging queries are "this service, this time window, this text", which label indexing handles well. Teams that need fast needle-in-haystack search across everything pay for full-text indexing on a subset of logs.

### Deep dive 2: protecting apps and surviving spikes

<!-- anim: shed-sim -->

- Logging must never block the app: write to stdout or a local file; the agent is a separate process with a bounded memory buffer and a disk buffer.
- Kafka between agents and indexers turns spikes into lag instead of loss.
- Quotas per tenant stop one noisy service from hurting everyone. When over quota, drop in a defined order (DEBUG, then INFO) and emit a metric so the loss is visible.
- Collapse repeats at the agent ("same message 12,000 times in 10 s").

### Deep dive 3: cardinality, retention and compliance

- **Label cardinality:** labels must be low-cardinality (service, env, level). Putting a user id or request id in a label creates millions of tiny streams and kills the index. High-cardinality values belong in the log line, found by scanning or by structured metadata.
- **Retention:** time-partitioned storage means deleting old data is dropping whole chunks or indexes. Tiers: hot (recent, fast), warm (object storage, slower), archive (compressed, rarely read, cheap storage classes).
- **Compliance:** redact secrets and personal data at the agent, restrict access by team, and support deletion requests by limiting what personal data enters logs in the first place.

<!-- anim: ts-compress -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Agents]:::edge --> E1[(One search cluster)]:::cache
    end
    subgraph X100[100x]
      A2[Agents with disk buffers]:::edge --> G2[Gateways with quotas]:::svc --> K2[[Kafka]]:::queue
      K2 --> I2[Ingesters, sharded by stream hash]:::svc
      I2 --> O2[(Object storage chunks)]:::db
      Q2[Query frontend with result cache]:::svc --> O2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Indexing cost | Full-text on everything at TB per day | Label index for most logs, full-text for a subset |
| Incident spikes | 10x volume | Kafka buffer, quotas, drop DEBUG first |
| High-cardinality labels | Request ids as labels | Enforce label limits at ingest |
| Long-range queries | Scanning days of chunks | Split by time, parallel queriers, result cache |
| Storage cost | Months of data | Object storage, compression, tiered retention |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Agent tails stdout | App sends logs over the network | App never blocks on logging |
| Kafka buffer | Agents write straight to indexers | Spikes become lag, not loss |
| Label index + chunk scan | Full-text index on all logs | Much cheaper; most queries are narrow |
| Defined drop order under overload | Block producers | Logs must not take down production |
| Object storage for chunks | Replicated local disks | Cheap, durable, scales independently of compute |

## 9. Senior signals

- Treats cost per GB as a design driver, with numbers.
- Explains the write-time vs read-time indexing trade-off.
- Protects applications from the logging pipeline.
- Knows about label cardinality.
- Plans for incident spikes with buffers, quotas and visible drops.
- Uses time partitioning for retention.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify sources, search needs, retention, freshness |
| 5 to 10 | Estimate volume, compressed size, tiers |
| 10 to 18 | Pipeline: agent, gateway, Kafka, ingesters, storage |
| 18 to 28 | Indexing choice and query path |
| 28 to 36 | Spikes, quotas, app safety |
| 36 to 42 | Cardinality, retention, compliance |
| 42 to 45 | Alerts and trade-offs |

**Common mistakes:** apps sending logs synchronously; indexing every word of every log without looking at cost; user ids as labels; no buffer for incident spikes.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store logs | Plus search | Plus freshness, retention tiers, access, cost |
| Estimation | None | Lines per second | Volume, compressed size, tier sizes |
| Collection | App sends | Agents | Agents with buffers, redaction, batching |
| Pipeline | Direct to DB | Queue | Kafka buffer, quotas, ingesters |
| Indexing | One choice | Two options | Trade-off with costs and query patterns |
| Query | Scan all | Index lookup | Time splitting, parallel queriers, caching |
| Operations | Ignored | Retention | Spikes, cardinality, drop policy, compliance |

## 12. Concepts used

- [Observability](../../concepts/08-specialised/observability.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)

## References

- Grafana Loki documentation, "Loki architecture". https://grafana.com/docs/loki/latest/get-started/architecture/
- Elastic documentation, "Data streams" (time-based indices for logs). https://www.elastic.co/guide/en/elasticsearch/reference/current/data-streams.html
- Fluent Bit documentation, "Buffering and storage". https://docs.fluentbit.io/manual/administration/buffering-and-storage
