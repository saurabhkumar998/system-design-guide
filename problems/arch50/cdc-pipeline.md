# Design a change data capture (CDC) pipeline

> Tier: Arch 50 · Difficulty: medium to hard · Concepts: [write-ahead log](../../concepts/07-storage/wal.md), [Kafka](../../concepts/05-async-events/kafka.md), [replication](../../concepts/03-distributing-data/replication.md), [schema evolution](../../concepts/02-databases/schema-evolution.md), [idempotency](../../concepts/05-async-events/idempotency.md)

**In one line:** turn every insert, update and delete in your operational databases into an ordered stream of events, so search indexes, caches, warehouses and other services stay in sync without the application writing to them.

<!-- anim: cdc-dual -->

## 1. Clarify requirements

**Functional**

- Capture row-level changes (insert, update, delete, with before and after values) from Postgres and MySQL databases.
- Publish them as events, one stream per table, in commit order per row.
- Support an initial snapshot (backfill) of existing data, then live changes, with no gap or duplicate window that consumers can't handle.
- Handle schema changes (added columns, renamed tables) without breaking consumers.
- Let many consumers read independently: search indexer, cache invalidator, warehouse loader, other services.

**Non-functional**

- No lost changes. Duplicates are allowed (at-least-once), so consumers must be idempotent.
- End-to-end delay under a few seconds.
- Minimal load on the source databases.
- Survive connector, broker and database failover.

**Out of scope:** query-based polling ("SELECT where updated_at > ..."), which misses deletes and adds load; mention it as the simple alternative.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Source databases | 200 databases, 5,000 tables | Many connectors, managed as a fleet |
| Change rate | 200 DBs × 500 changes per second | 100K events per second |
| Event size | Before + after values, about 1 KB | 100 MB/s into Kafka |
| Retention | 7 days of change topics | About 60 TB with replication factor 3 |
| Snapshot | Largest table 2 billion rows | Hours: must be chunked and resumable |
| Log retention on source | Connector down 2 hours at 50 MB/s WAL | 360 GB of WAL kept by the replication slot |

<!-- anim: kafka-groups -->

The last row is the operational trap: a stuck connector makes the database keep log files it would otherwise delete.

## 3. API design

Pipelines are configured, not called per event:

```text
POST /pipelines      {source: {type: postgres, dsn_secret, tables: ["orders", "customers"]},
                      snapshot: initial | never, topic_prefix: "cdc.shop", format: avro}
GET  /pipelines/{id} -> {state, source_position (LSN), lag_seconds, snapshot_progress}
POST /pipelines/{id}/resnapshot  {tables: ["orders"]}
```

Event format published to `cdc.shop.orders`:

```text
key:   {order_id: 881}
value: {op: "u", ts_ms, source: {lsn, txid, table}, before: {...}, after: {...}, schema_id: 7}
```

## 4. Data model

```mermaid
erDiagram
    PIPELINE {
        string pipeline_id PK
        string source_type
        string tables
        string state "snapshotting, streaming, paused, failed"
    }
    SOURCE_OFFSET {
        string pipeline_id PK
        string position "LSN or binlog file + position"
        string snapshot_cursor
        timestamp committed_at
    }
    SCHEMA_VERSION {
        int schema_id PK
        string subject "cdc.shop.orders-value"
        string definition
        int version
    }
    CHANGE_EVENT {
        string key "primary key"
        string op "c, u, d, r (snapshot read)"
        string before
        string after
        string position
        int schema_id FK
    }
    PIPELINE ||--|| SOURCE_OFFSET : tracks
    SCHEMA_VERSION ||--o{ CHANGE_EVENT : describes
```

Offsets are stored in a compacted Kafka topic (or the platform's own store) and are written only after the events up to that position are acknowledged by Kafka.

## 5. High-level design

```mermaid
flowchart TB
    APP[Services]:::client --> PG[(Postgres primary<br/>WAL, replication slot)]:::db
    APP --> MY[(MySQL primary<br/>binlog)]:::db
    PG --> C1[CDC connector workers<br/>Kafka Connect cluster]:::svc
    MY --> C1
    C1 --> SR[Schema registry]:::edge
    C1 --> K[[Kafka<br/>topic per table, key = primary key]]:::queue
    C1 --> OFF[(Offsets topic)]:::db
    K --> SI[Search indexer]:::svc --> ES[(Search)]:::cache
    K --> CI[Cache invalidator]:::svc --> RC[(Redis)]:::cache
    K --> WL[Warehouse loader]:::svc --> DW[(Lakehouse)]:::db
    K --> OS[Other services<br/>react to changes]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: cdc-flow -->

### One change, end to end

```mermaid
sequenceDiagram
    participant A as Orders service
    participant D as Postgres
    participant C as Connector
    participant K as Kafka
    participant S as Search indexer
    A->>D: UPDATE order 881 and COMMIT
    D-->>C: logical decoding message at LSN 0 3A9F
    C->>K: produce key 881 (acks all)
    K-->>C: ack
    C->>K: store offset LSN 0 3A9F
    C->>D: confirm flush LSN (slot may free WAL)
    K->>S: change for order 881
    S->>S: upsert if event LSN is newer than stored
```

1. Applications write only to their database; the commit goes into the write-ahead log as usual.
2. The connector subscribes as a logical replication client and decodes committed row changes in commit order.
3. It produces events keyed by primary key, so all changes to a row land on one partition in order, and registers the schema.
4. After Kafka acknowledges, it stores the source position and tells the database it may free older log segments.
5. Failure path: on restart the connector resumes from the stored position; events after the last stored offset are sent again, and consumers drop them by comparing log positions.

## 6. Deep dives

### Deep dive 1: why log-based CDC instead of dual writes or polling

- **Dual writes** (app writes DB, then publishes to Kafka or the index) are not atomic. A crash between the two loses the second write; concurrent requests can reach the two systems in different orders. The errors are silent.
- **Polling** an `updated_at` column misses deletes and intermediate states, adds query load, and needs the column everywhere.
- **The log** already exists, is ordered, includes deletes, and costs the database little to stream. The [outbox pattern](../../concepts/06-transactions-resilience/distributed-transactions.md) is the cousin: when you want *business events* rather than row changes, write an outbox row in the same transaction and let CDC publish that table.

<!-- anim: outbox -->

### Deep dive 2: snapshot plus stream without gaps

- A new consumer needs current state, not just future changes. The connector reads the table in primary-key chunks while also streaming the log.
- Watermark-based snapshotting (the DBLog approach): write a low watermark to the log, read a chunk, write a high watermark; while the log is between the two watermarks, drop chunk rows that the log also changed, because the log version is newer. Snapshots are resumable and don't lock tables.
- Snapshot events carry `op: r` so consumers can tell backfill from live changes.

<!-- anim: wal-crash -->

### Deep dive 3: schemas, ordering and consumer correctness

<!-- anim: schema-rollout -->

- **Schema changes:** a schema registry stores every version; compatibility rules (backward compatible: only add optional columns) are enforced. Breaking changes (renames, type changes) go through a new topic or a migration plan.
- **Ordering:** guaranteed per key (one partition), not across tables. A consumer that joins orders and customers must handle them arriving in either order, or use transaction metadata to group events by transaction id.
- **Idempotency:** consumers store the source position (LSN) per key and ignore older events; deletes become tombstones so compacted topics drop the key.
- **Failover:** when the database fails over to a replica, the replication slot must exist on the new primary (logical slot failover), or the connector must re-snapshot.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      D1[(One database)]:::db --> C1[One connector]:::svc --> K1[[Kafka]]:::queue --> S1[Search]:::cache
    end
    subgraph X100[100x]
      D2[(Hundreds of databases)]:::db --> W2[Connect cluster<br/>one task per source]:::svc
      W2 --> K2[[Topics per table, many partitions]]:::queue
      K2 --> F2[Consumer groups scaled per sink]:::svc
      MON[Lag and slot-size monitors]:::edge --> W2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Source disk fills | Connector stopped, slot holds WAL | Alert on slot size, cap retained WAL, re-snapshot as last resort |
| One connector per database is serial | Very high change rates | Partition the source (per table) or accept per-database limits |
| Large transactions | Bulk updates of millions of rows | Stream changes as they are decoded, raise producer limits |
| Hot rows | One row updated thousands of times per second | Compacted topics, consumers only need the latest value |
| Snapshot of huge tables | Billions of rows | Chunked, resumable, parallel by key range |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Log-based CDC | Dual writes, polling | Atomic with the commit, ordered, sees deletes |
| At-least-once + idempotent consumers | Exactly-once end to end | Much simpler; consumers dedupe by position |
| Key by primary key | Round robin | Per-row ordering |
| Row-change events for data sync | Only domain events | Generic, no app changes; use the outbox for domain events |
| Schema registry with compatibility checks | Schemaless JSON | Safe evolution for many consumers |

## 9. Senior signals

- Explains the dual-write problem precisely, with both failure modes.
- Knows that replication slots retain WAL and plans monitoring for it.
- Handles the initial snapshot and its merge with the live stream.
- Separates row-level CDC from domain events (outbox).
- Talks about per-key ordering and idempotent consumers.
- Plans for schema evolution and database failover.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify sources, consumers, delay, guarantees |
| 5 to 10 | Estimate change rate, event size, retention |
| 10 to 15 | Why CDC: dual writes and polling fail |
| 15 to 25 | Pipeline: log, connector, Kafka, offsets, consumers |
| 25 to 32 | Snapshot plus stream |
| 32 to 40 | Ordering, idempotency, schema changes |
| 40 to 45 | Failures: connector down, DB failover; trade-offs |

**Common mistakes:** dual writes "with retries"; forgetting deletes; no plan for initial data; assuming global ordering across tables; ignoring WAL retention on the source.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Sync data | Plus consumers | Plus deletes, ordering, snapshot, schemas |
| Motivation | None | "Decouple" | Dual-write and polling failure modes |
| Capture | Triggers or polling | Read the log | Logical replication, positions, slot retention |
| Delivery | Fire and forget | At-least-once | Plus idempotent consumers by position |
| Snapshot | Ignored | Full copy | Chunked, watermark merge, resumable |
| Schemas | Ignored | Versioned | Registry with compatibility rules |
| Operations | None | Lag metric | Slot size, failover, re-snapshot |

## 12. Concepts used

- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Schema evolution](../../concepts/02-databases/schema-evolution.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)

## References

- Debezium documentation, "PostgreSQL connector". https://debezium.io/documentation/reference/stable/connectors/postgresql.html
- Andreakis and Papapanagiotou, "DBLog: A Watermark Based Change-Data-Capture Framework" (Netflix). https://arxiv.org/abs/2010.12597
- PostgreSQL documentation, "Logical decoding". https://www.postgresql.org/docs/current/logicaldecoding.html
