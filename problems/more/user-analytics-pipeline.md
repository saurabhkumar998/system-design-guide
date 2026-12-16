# Design a user analytics pipeline

> Tier: More problems · Difficulty: medium · Concepts: [Kafka](../../concepts/05-async-events/kafka.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [schema evolution](../../concepts/02-databases/schema-evolution.md), [distributed file systems](../../concepts/07-storage/distributed-file-systems.md)

**In one line:** collect billions of product events a day from apps and websites, keep them raw and cheap, turn them into trustworthy tables (users, sessions, funnels, retention), and answer analysts' questions in seconds, plus a few live numbers in real time.

<!-- anim: ua-session -->

## 1. Clarify requirements

**Functional**

- SDKs for web and mobile send events (screen views, taps, purchases) with properties.
- Real-time: active users now, top pages, error spikes (seconds to a minute).
- Batch: sessions, funnels, retention cohorts, daily active users; SQL access for analysts.
- Schema registry: events have owners and versioned schemas.
- Privacy: consent flags, user deletion requests, retention limits.

**Non-functional**

- 5B events per day, peaks 200K per second; bursts after app releases.
- No silent loss; duplicates removed downstream.
- Daily tables ready by 6 AM; queries over a month in seconds to a minute.

**Out of scope:** BI tool UI, experimentation statistics (see the A/B testing design).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Events | 5B per day ÷ 86,400 | About 60K per second, 200K peak |
| Raw size | 5B × 500 bytes | 2.5 TB per day before compression |
| Columnar compressed | About 8x | About 300 GB per day, 110 TB per year |
| Stream retention | 3 days of raw | About 7.5 TB in the stream |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/collect  {batch: [{event_id, name, user_id?, anonymous_id, ts_client, properties}], sdk_version}
Schema registry: PUT /v1/schemas/{event_name}  {version, fields, owner}
Privacy: POST /v1/privacy/delete  {user_id}
Analysts: SQL over warehouse tables (events, sessions, users, funnels)
```

## 4. Data model

```mermaid
erDiagram
    RAW_EVENT {
        string event_id PK
        string name
        string user_id
        string anonymous_id
        timestamp ts_client
        timestamp ts_server
        string properties
        int schema_version
    }
    SESSION {
        string session_id PK
        string user_id
        timestamp started_at
        int duration_s
        int events
    }
    DAILY_USER {
        date day PK
        string user_id PK
        int sessions
        bool converted
    }
    IDENTITY_MAP {
        string anonymous_id PK
        string user_id
    }
    RAW_EVENT }o--|| SESSION : grouped
    SESSION }o--|| DAILY_USER : rolled_up
```

## 5. High-level design

```mermaid
flowchart TB
    SDK[Web and app SDKs]:::client --> COL[Collectors behind load balancer]:::edge --> K[[Event stream by user]]:::queue
    SR[(Schema registry)]:::db --> COL
    K --> RT[Real-time jobs: active users, errors]:::svc --> RTS[(Live metrics store)]:::cache
    K --> SNK[Lake writer]:::svc --> LAKE[(Data lake: columnar files by date and hour)]:::db
    LAKE --> BATCH[Batch jobs: dedupe, identity, sessions, funnels]:::svc --> WH[(Warehouse tables)]:::db
    WH --> BI[Dashboards and SQL]:::client
    DEL[Privacy deletions]:::svc --> LAKE
    DEL --> WH
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ua-flow -->

### Daily batch

```mermaid
sequenceDiagram
    participant L as Lake
    participant J as Batch job
    participant W as Warehouse
    participant Q as Quality checks
    J->>L: read events for yesterday plus late arrivals
    J->>J: dedupe by event id, map anonymous ids to users
    J->>J: build sessions, funnels, daily users
    J->>Q: row counts, null rates, totals versus yesterday
    Q-->>J: pass
    J->>W: swap in new partitions
```

1. SDKs batch events with ids and client timestamps; collectors validate against the schema registry and add server time.
2. Events land in a stream partitioned by user (keeps a user's events together for sessions).
3. Real-time jobs compute a few live metrics; a writer lands raw events in the lake as columnar files.
4. Batch jobs dedupe, stitch anonymous and logged-in identities, build sessions and models, run quality checks and publish partitions to the warehouse.
5. Late events (offline phones) are included by reprocessing the last few days.
6. Failure path: if the lake writer falls behind, the stream holds three days; if a batch job produces suspicious numbers, quality checks block publishing and keep yesterday's tables.

## 6. Deep dives

### Deep dive 1: schemas and evolution

- Every event has a registered, versioned schema with an owner; collectors reject or quarantine invalid events.
- Additive changes are safe; renames go through a new field and a migration window.

<!-- anim: schema-rollout -->

### Deep dive 2: storage layout for fast queries

- Columnar files partitioned by date (and event name) so queries read only needed columns and days.
- Compaction merges small hourly files into larger daily files.
- Pre-aggregated tables for common dashboards.

<!-- anim: row-vs-column -->

### Deep dive 3: correctness

- Dedupe by event id; client clocks are wrong, so order by server time with client time as a hint.
- Identity stitching: anonymous id → user id after login, applied retroactively for the session.
- Data quality checks and lineage; privacy deletions rewrite affected partitions.

<!-- anim: exactly-once -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> D1[(Events table in production DB)]:::db
    end
    subgraph X100[100x]
      C2[Collectors]:::edge --> K2[[Stream]]:::queue --> L2[(Columnar lake)]:::db --> W2[(Warehouse)]:::db
      K2 --> R2[Real-time jobs]:::svc
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Analytics in the production DB | Any real volume | Separate pipeline and warehouse |
| Small files | Many hourly partitions | Compaction |
| Schema chaos | Many teams | Registry with owners and validation |
| Slow queries | Months of data | Partitioning, columnar, aggregates |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Raw lake plus modelled warehouse | Only aggregates | Re-computable, new questions answerable |
| Batch for most metrics | Everything streaming | Simpler, correct with late data |
| Partition stream by user | By event type | Sessions need a user's events together |

## 9. Senior signals

- Separates collection, raw storage and modelling.
- Handles late data, duplicates and identity.
- Plans schema governance and privacy deletion.
- Uses real-time only where it matters.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify metrics, freshness, privacy |
| 5 to 10 | Estimate volume and storage |
| 10 to 15 | Collection API and schemas |
| 15 to 25 | Stream, lake and real-time path |
| 25 to 35 | Batch modelling: dedupe, identity, sessions |
| 35 to 45 | Quality, privacy, scaling, trade-offs |

**Common mistakes:** writing events to the production database; no dedupe; trusting client clocks; no schema ownership.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Count events | Plus dashboards | Plus sessions, funnels, privacy, freshness |
| Collection | Direct writes | Collector | Batched SDK, validation, server time |
| Storage | Row DB | Lake | Columnar, partitioned, compacted |
| Modelling | None | Aggregates | Dedupe, identity, sessions, quality checks |
| Late data | Ignored | Dropped | Reprocessing window |
| Schemas | None | Docs | Registry, versioning, owners |
| Privacy | Ignored | Consent | Consent, deletion, retention |

## 12. Concepts used

- [Kafka](../../concepts/05-async-events/kafka.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Schema evolution](../../concepts/02-databases/schema-evolution.md)
- [Distributed file systems](../../concepts/07-storage/distributed-file-systems.md)

## References

- Apache Parquet documentation. https://parquet.apache.org/docs/
