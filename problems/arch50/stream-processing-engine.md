# Design a stream processing engine

> Tier: Arch 50 · Difficulty: hard · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [Kafka](../../concepts/05-async-events/kafka.md), [idempotency and exactly-once](../../concepts/05-async-events/idempotency.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [storage engines](../../concepts/02-databases/storage-engines.md)

**In one line:** a platform (in the style of Flink or Kafka Streams) where users write jobs like "count payments per merchant per minute" and the engine runs them across many machines, continuously, with correct results after crashes.

<!-- anim: spe-flow -->

## 1. Clarify requirements

**Functional**

- Users submit jobs as a graph of operators: sources, map and filter, key by, windows, joins, aggregations, sinks.
- Event-time windows (tumbling, sliding, session) with late-data handling.
- Keyed state that operators can read and update (counts, last seen values, joins).
- Exactly-once results for supported sinks; at-least-once for others.
- Scale a job up or down; upgrade job code while keeping its state.

**Non-functional**

- Throughput: millions of events per second per job across a cluster.
- Latency: sub-second end to end for most jobs.
- State up to terabytes per job.
- Recovery within a minute of a machine failure, without data loss.
- Multi-tenant: one bad job must not take down others.

**Out of scope:** the SQL layer (mention as an extension), the message broker itself (use [Kafka](../../concepts/05-async-events/kafka.md)), batch processing.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Input | 2M events per second × 500 bytes | 1 GB/s into one large job |
| Per-task throughput | 50K to 200K simple events per second per core | 10 to 40 parallel tasks for that job |
| Keyed state | 100M keys × 200 bytes | 20 GB, on local disk (RocksDB) per task |
| Checkpoint | Incremental: only changed files, every 30 s | A few GB uploaded per checkpoint instead of 20 GB |
| Replay on failure | 30 s of input at 1 GB/s | 30 GB to re-read from Kafka |
| Network shuffle | Every key-by repartitions data | Can double or triple network traffic |

<!-- anim: est-calc -->

The checkpoint interval is a trade-off: shorter means less to replay after a crash, longer means less overhead and, with transactional sinks, it is also the delay before results become visible.

## 3. API design

User-facing job API (code, in the style of a fluent builder):

```text
payments = source(kafka("payments"), watermark = bounded_lateness(10s))
payments
  .key_by(p -> p.merchant_id)
  .window(tumbling(1 min), allowed_lateness = 2 min)
  .aggregate(sum(amount), count())
  .sink(kafka_transactional("merchant_minute_totals"))
```

Control-plane API:

```text
POST /jobs                {jar_or_image, entry, parallelism, config}       -> {job_id}
POST /jobs/{id}/savepoint                                                   -> {savepoint_uri}
POST /jobs/{id}/rescale   {parallelism}       (savepoint, stop, restart with new parallelism)
POST /jobs/{id}/upgrade   {new_image, from_savepoint}
GET  /jobs/{id}/metrics   -> {throughput, lag, checkpoint_duration, backpressure_by_task}
```

## 4. Data model

```mermaid
erDiagram
    JOB {
        string job_id PK
        string tenant
        string image
        int parallelism
        string status
        string latest_checkpoint
    }
    TASK {
        string task_id PK
        string job_id FK
        string operator
        int subtask_index
        string worker
        string key_group_range "e.g. 0 to 127"
    }
    CHECKPOINT {
        bigint checkpoint_id PK
        string job_id FK
        string status "in progress, complete, failed"
        string metadata_uri
        timestamp completed_at
    }
    STATE_HANDLE {
        bigint checkpoint_id FK
        string task_id FK
        string files_uri "SST files in S3"
        string source_offsets
    }
    JOB ||--o{ TASK : runs
    JOB ||--o{ CHECKPOINT : takes
    CHECKPOINT ||--o{ STATE_HANDLE : contains
```

Keys are hashed into a fixed number of key groups (for example 4,096). Tasks own ranges of key groups, so rescaling moves whole key groups instead of rehashing every key.

## 5. High-level design

```mermaid
flowchart TB
    U[Job owner]:::client --> JM[Job manager<br/>scheduling, checkpoints, HA via ZooKeeper or etcd]:::svc
    JM --> RM[Resource manager<br/>Kubernetes]:::edge
    RM --> W1[Worker 1<br/>task slots]:::svc
    RM --> W2[Worker 2<br/>task slots]:::svc
    SRC[[Kafka topics]]:::queue --> W1
    SRC --> W2
    W1 <-->|shuffle by key| W2
    W1 --> LS1[(Local state<br/>RocksDB)]:::cache
    W2 --> LS2[(Local state<br/>RocksDB)]:::cache
    W1 --> SNK[[Sinks: Kafka, DB, lake]]:::queue
    W2 --> SNK
    LS1 -.incremental checkpoints.-> CS[(Checkpoint store<br/>S3)]:::db
    LS2 -.incremental checkpoints.-> CS
    JM --> CS
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Submitting and running a job

```mermaid
sequenceDiagram
    participant U as Owner
    participant J as Job manager
    participant R as Resource manager
    participant W as Workers
    participant S as Checkpoint store
    U->>J: submit job, parallelism 16
    J->>J: build execution graph, operators chained
    J->>R: request 16 task slots
    R-->>J: slots on 4 workers
    J->>W: deploy tasks with key-group ranges
    W->>W: read Kafka, process, shuffle, write sinks
    loop every 30 s
        J->>W: inject checkpoint barrier
        W->>S: upload changed state files and offsets
        W-->>J: acknowledged
    end
```

1. The job manager turns the user's operator graph into an execution graph, chaining operators that don't need a shuffle into one task to avoid serialisation.
2. Tasks are placed in slots on workers; each keyed task owns a range of key groups and keeps their state in a local embedded store.
3. Records flow through network buffers between tasks; key-by operators repartition by key hash.
4. Watermarks travel with the data and tell window operators when event time has passed the end of a window.
5. Failure path: on a task failure, the job manager restarts affected tasks (or the whole job), restores state from the last completed checkpoint and rewinds sources to the saved offsets.

## 6. Deep dives

### Deep dive 1: exactly-once with checkpoint barriers

<!-- anim: exactly-once -->

- Barriers are injected at the sources and flow with the records. When an operator has received the barrier on all inputs, it snapshots its state and forwards the barrier. This captures a consistent cut across the whole job without stopping it (the Chandy-Lamport idea).
- State snapshots are asynchronous and incremental: the embedded LSM store's immutable files are uploaded once and reused by later checkpoints.
- Exactly-once *inside* the engine comes from restoring state and offsets together. Exactly-once *to the outside* needs either idempotent sinks (upsert by key) or transactional sinks that pre-commit at the barrier and commit when the checkpoint completes (two-phase commit).
- Unaligned checkpoints let barriers overtake buffered records when there is backpressure, so checkpoints don't stall under load.

### Deep dive 2: event time, watermarks and late data

<!-- anim: stream-windows -->

- Processing time is when the engine sees an event; event time is when it happened. Mobile clients and partitions deliver events out of order, so correct windows use event time.
- A watermark is the engine's claim "no events older than T are still coming". Sources emit it (for example, highest seen timestamp minus 10 seconds); operators take the minimum across inputs.
- When the watermark passes a window's end, the window fires. Events that arrive later are either added within an allowed lateness (emitting an update) or sent to a side output for correction.
- An idle partition holds back the watermark for everyone; mark idle sources so they are ignored.

### Deep dive 3: scaling, skew and backpressure

<!-- anim: spe-skew -->

- **Rescaling:** take a savepoint, stop, restart with a new parallelism; key groups are redistributed to the new tasks, so state moves in whole chunks.
- **Skew:** one hot key overloads one task, and adding parallelism doesn't help. Use two-stage aggregation (local pre-aggregation or salting, then a final combine).
- **Backpressure:** each network channel has a bounded number of buffers (credit-based flow control). When a downstream task is slow, upstream tasks block and, finally, the sources slow their reads from Kafka. Lag grows in Kafka, where it is safe, instead of memory blowing up.

<!-- anim: shed-sim -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      K1[[Kafka]]:::queue --> C1[Consumer app<br/>state in memory]:::svc --> D1[(Database writes per event)]:::db
    end
    subgraph X100[100x]
      K2[[Kafka, many partitions]]:::queue --> T2[Parallel tasks<br/>key groups]:::svc
      T2 --> R2[(RocksDB state per task)]:::cache
      R2 -.incremental.-> S2[(S3 checkpoints)]:::db
      T2 --> O2[[Transactional sink]]:::queue
      JM2[HA job manager]:::svc --> T2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| State in heap memory | Gigabytes of keyed state, GC pauses | Embedded RocksDB on local SSD |
| Full checkpoints | Terabytes of state | Incremental checkpoints |
| Checkpoint stalls | Backpressure delays barriers | Unaligned checkpoints, buffer debloating |
| Hot keys | Skewed data | Two-stage aggregation |
| Recovery time | Large state download | Local recovery from the previous copy, smaller regions |
| Job manager | Single point of failure | Standby with leader election |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Continuous record-at-a-time processing | Micro-batches | Lower latency; micro-batches are simpler but add seconds |
| Local embedded state | Remote database per lookup | No network hop per record |
| Barrier checkpoints | Per-record acknowledgements | Far less overhead, consistent snapshots |
| Key groups | Rehash keys on rescale | Moves state in chunks |
| Event time with watermarks | Processing time | Correct results with out-of-order data |
| Transactional sinks | At-least-once output | Exactly-once results, at the cost of visibility delay |

## 9. Senior signals

- Explains how barriers make a consistent snapshot without pausing the job.
- Distinguishes exactly-once state from exactly-once output, and names idempotent or transactional sinks.
- Uses event time and watermarks, and handles idle partitions and late data.
- Knows that hot keys cap throughput regardless of parallelism.
- Describes credit-based backpressure ending at the source.
- Plans for rescaling and job upgrades with savepoints.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify job model, guarantees, scale, latency |
| 5 to 10 | Estimate throughput, state size, checkpoint size |
| 10 to 18 | Architecture: job manager, workers, tasks, shuffle, state |
| 18 to 28 | Fault tolerance: checkpoints, recovery, exactly-once sinks |
| 28 to 35 | Event time, watermarks, late data |
| 35 to 42 | Scaling, skew, backpressure |
| 42 to 45 | Upgrades, multi-tenancy, trade-offs |

**Common mistakes:** claiming exactly-once without explaining sinks; using processing time for business windows; keeping all state in memory with no checkpoints; scaling by adding tasks when the problem is a hot key.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Process events | Plus windows and state | Plus guarantees, rescaling, upgrades |
| Estimation | None | Throughput | Plus state, checkpoint and replay size |
| Architecture | Consumers | Workers + coordinator | Execution graph, slots, shuffles, key groups |
| Fault tolerance | Retries | Checkpoint state | Barriers, offsets with state, recovery steps |
| Exactly-once | Claimed | Idempotent sinks | Plus transactional two-phase sinks |
| Time | Processing time | Event time | Watermarks, lateness, idle sources |
| Scaling | More machines | Partitioning | Skew, backpressure, incremental state |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [Storage engines (LSM trees)](../../concepts/02-databases/storage-engines.md)

## References

- Carbone et al., "Lightweight Asynchronous Snapshots for Distributed Dataflows". https://arxiv.org/abs/1506.08603
- Apache Flink documentation, "Stateful stream processing" and "Checkpointing". https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/stateful-stream-processing/
- Akidau et al., "The Dataflow Model" (Google). https://research.google/pubs/the-dataflow-model-a-practical-approach-to-balancing-correctness-latency-and-cost-in-massive-scale-unbounded-out-of-order-data-processing/
