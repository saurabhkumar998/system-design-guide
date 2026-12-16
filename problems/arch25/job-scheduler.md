# Design a distributed job scheduler

> Tier: Arch 25 · Difficulty: medium · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [consensus and coordination](../../concepts/03-distributing-data/consensus.md), [sharding](../../concepts/03-distributing-data/sharding.md), [idempotency](../../concepts/05-async-events/idempotency.md), [replication](../../concepts/03-distributing-data/replication.md)

**In one line:** let teams register one-off and recurring (cron) jobs, run each one on time, exactly once in effect, across a fleet of workers, and keep doing so when machines die.

<!-- anim: js-flow -->

## 1. Clarify requirements

**Functional**

- Create, update, pause and delete jobs: one-off ("run at 14:30"), delayed ("in 10 minutes") or recurring (cron expression with a time zone).
- Run each job's payload on a worker: an HTTP callback, a container, or a message to a queue.
- Retries with backoff, a timeout per run, and a run history (status, start, end, error) per job.
- Optional: dependencies between jobs (run B after A succeeds), priorities, per-team quotas.

**Non-functional**

- Scale: 100 million registered jobs, 10,000 runs per second at peak (top of the hour is spiky).
- Timeliness: a run starts within a few seconds of its due time.
- Reliability: no run is silently lost; a run may be delivered twice, so job handlers must be idempotent.
- Highly available: no single scheduler machine whose death stops all jobs.

**Out of scope:** the code inside jobs, a full workflow engine (mention Airflow or Temporal as the next step), building the container platform.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Job definitions | 100M × 1 KB | 100 GB, fits a sharded database |
| Average runs | 300M runs per day ÷ 86,400 | About 3,500 per second |
| Peak runs | Top-of-hour spike, 3× average | About 10,000 per second |
| Run history | 300M × 500 B × 30 days | About 4.5 TB, partition by day and expire |
| Scheduler shards | 10,000 per second ÷ 2,000 per shard | 5 shards, run 10 for headroom |

<!-- anim: js-buckets -->

The spike matters more than the average: humans love `0 * * * *`. Adding a little random jitter to recurring jobs that don't need an exact minute flattens the peak.

## 3. API design

```text
POST   /v1/jobs                {name, schedule: "0 9 * * *" | run_at, tz, target, payload,
                                retry: {max: 5, backoff: "exp"}, timeout_s, idempotency_key}
                               -> 201 {job_id, next_run_at}
GET    /v1/jobs/{id}           -> job with next_run_at, status
PATCH  /v1/jobs/{id}           {schedule | paused: true}
DELETE /v1/jobs/{id}
GET    /v1/jobs/{id}/runs?cursor=…   -> run history, newest first
POST   /v1/jobs/{id}/trigger   -> run now (manual)

# Worker side (internal)
POST   /internal/runs/{run_id}/heartbeat
POST   /internal/runs/{run_id}/complete   {status, output, error}
```

The `idempotency_key` on create stops a client retry from registering the job twice. The run id is `job_id + scheduled_time`, which makes every later step idempotent too.

## 4. Data model

```mermaid
erDiagram
    JOB {
        uuid job_id PK
        string owner_team
        string schedule "cron or null"
        string tz
        timestamp next_run_at "indexed"
        int bucket "minute of next_run_at, partition key"
        string target
        json payload
        json retry_policy
        string status "active or paused"
        int version "for compare-and-set"
    }
    RUN {
        string run_id PK "job_id plus scheduled time"
        uuid job_id FK
        timestamp scheduled_at
        timestamp started_at
        timestamp finished_at
        int attempt
        string state "queued, running, succeeded, failed, dead"
        string worker_id
        timestamp lease_until
    }
    JOB ||--o{ RUN : produces
```

- Jobs are found by due time, so the hot index is `(bucket, next_run_at)`. Partitioning by time bucket keeps each scheduler's scan small; partitioning by `job_id` keeps writes spread. A common answer: store jobs by `job_id`, and keep a separate "due index" table keyed by `(bucket, job_id)`.
- Run history is append-heavy and time-ordered: a wide-column store or a partitioned table with TTL.

## 5. High-level design

```mermaid
flowchart TB
    C[Clients and teams]:::client --> API[Job API]:::svc
    API --> JDB[(Jobs DB<br/>job table + due index)]:::db
    COORD[Coordinator<br/>etcd or ZooKeeper<br/>bucket leases]:::edge -.assigns buckets.-> S1
    COORD -.-> S2
    S1[Scheduler shard 1]:::svc -->|scan due buckets| JDB
    S2[Scheduler shard 2]:::svc -->|scan due buckets| JDB
    S1 --> Q[[Ready queue<br/>per priority]]:::queue
    S2 --> Q
    Q --> W1[Worker pool]:::svc
    W1 -->|heartbeat, complete| RDB[(Run history)]:::db
    W1 --> T[Targets: HTTP, containers, queues]:::edge
    Q -.too many attempts.-> DLQ[[Dead-letter queue]]:::bad
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Dispatch path

```mermaid
sequenceDiagram
    participant S as Scheduler shard
    participant D as Jobs DB
    participant Q as Ready queue
    participant W as Worker
    participant R as Run history
    loop every second
        S->>D: SELECT due jobs in my buckets up to now plus 5 s
    end
    S->>D: UPDATE job SET next_run_at = next, version = v+1 WHERE version = v
    S->>R: INSERT run (job, 09:00) state queued
    S->>Q: enqueue run id
    Q->>W: deliver with lease
    W->>R: state running, heartbeat
    W->>R: state succeeded
```

1. A client creates a job. The API computes `next_run_at` from the cron expression and time zone, and writes the job and its due-index entry.
2. The coordinator gives each scheduler shard a lease on a set of buckets (or hash ranges of job ids). Each shard polls its own buckets every second, a few seconds ahead.
3. For each due job, the shard advances `next_run_at` with a compare-and-set and inserts a run row with a deterministic run id. If the insert hits a duplicate key, the run was already created, so nothing happens twice.
4. The run goes onto a ready queue; workers lease it, heartbeat, and report the outcome.
5. Failure path: a worker that stops heartbeating loses its lease and the run is retried with backoff; after the maximum attempts it goes to the dead-letter queue and the owner is alerted. A scheduler that dies loses its lease and another shard resumes from the last checkpoint.

## 6. Deep dives

### Deep dive 1: finding due jobs cheaply

| Approach | How | Good for | Weak spot |
| --- | --- | --- | --- |
| Poll an index on `next_run_at` | `WHERE next_run_at <= now` | Simple, up to thousands of runs per second | One hot index; every shard fights over it |
| Time buckets | One partition per minute, each owned by one shard | Scales horizontally | Bucket size and skew need tuning |
| In-memory timing wheel | Load the next few minutes into a hierarchical timing wheel; fire from memory | Very precise, low database load | Must reload after a crash |
| Delayed-delivery queue | Put the message in a queue with a delay (SQS, Redis sorted set by score) | One-off delays | Limited max delay; cron still needs a scheduler |

A strong answer combines the second and third: buckets in the database for durability, a timing wheel in memory for the next few minutes.

### Deep dive 2: exactly once in effect

- True exactly-once delivery is impossible across a network; aim for **at-least-once delivery plus idempotent effects**.
- The deterministic run id `job_id + scheduled_time` is the key: inserting it twice fails, and handlers can record "run X done" in the same transaction as their effect.
- **Leases with fencing tokens** stop two schedulers or two workers acting at once: a scheduler that paused for a long garbage collection wakes up holding an old token, and its writes are rejected.
- Missed runs after an outage: choose a policy per job (run once now, run all missed, or skip). Say it out loud; interviewers like it.

<!-- anim: idempotent-retry -->

### Deep dive 3: fairness, priorities and the top-of-hour spike

- Separate ready queues per priority, and per-team quotas so one team's 1 million jobs cannot starve everyone else.
- Jitter recurring jobs that don't need the exact minute; pre-load the 09:00 bucket at 08:59.
- Autoscale workers on queue depth and age of the oldest message, not CPU.
- Long-running jobs heartbeat and extend their lease; short ones use a fixed timeout.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[One scheduler with a cron table]:::svc --> D1[(One SQL table, index on next_run_at)]:::db
    end
    subgraph X100[100x]
      A2[Scheduler shards with leased buckets<br/>timing wheel in memory]:::svc --> D2[(Sharded jobs DB + due index)]:::db
      A2 --> Q2[[Priority ready queues]]:::queue
      Q2 --> W2[Autoscaled workers]:::svc
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Single scheduler | Any crash stops everything | Shards with leases, failover in seconds |
| Due-time index | Thousands of polls per second on one index | Time buckets owned by shards |
| Top-of-hour spike | 10× burst at :00 | Jitter, pre-loading, priority queues |
| Run history size | Billions of rows | Partition by day, TTL, archive to object storage |
| Noisy team | One team floods jobs | Per-team quotas and fair queues |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| At-least-once with idempotent runs | Exactly-once delivery | Not achievable; idempotency gives the same effect |
| Leased buckets per shard | Every scheduler scans everything with locks | Less contention, clear ownership |
| Separate scheduler and workers | Scheduler runs jobs itself | A slow job cannot delay dispatch |
| Store next_run_at, compute next on dispatch | Pre-create all future runs | Cron jobs are unbounded; editing a schedule is easy |
| Pull-based workers with leases | Push to workers | Natural backpressure and crash recovery |

## 9. Senior signals

- Separates "deciding what is due" from "running it" and scales them separately.
- Explains why exactly-once is about idempotent effects and uses a deterministic run id.
- Uses leases and fencing tokens for ownership instead of hand-waving "a lock".
- Plans for the top-of-hour spike and noisy tenants.
- Defines a missed-run policy and time zone and daylight-saving handling.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify job types, scale, timeliness, delivery guarantees |
| 5 to 10 | Estimate runs per second and the spike, storage |
| 10 to 15 | API and data model with the run id |
| 15 to 25 | High-level design: API, store, scheduler shards, queue, workers |
| 25 to 35 | Deep dive: finding due jobs, leases and failover |
| 35 to 42 | Idempotency, retries, dead letters, missed runs |
| 42 to 45 | Fairness, quotas, workflows as an extension |

**Common mistakes:** one cron machine; scanning the whole table every second; promising exactly-once delivery; forgetting time zones and daylight saving; retrying without backoff.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Run jobs | Plus cron and retries | Plus timeliness, guarantees, scale, spike |
| Estimation | None | Runs per second | Peak, storage, shard count |
| Finding due jobs | Full scan | Index on next run | Buckets or timing wheel with ownership |
| Ownership and failover | Single node | Locks | Leases with fencing, checkpoint resume |
| Delivery semantics | Ignored | Retries | At-least-once plus idempotent run id |
| Workers | Ignored | Pool | Leases, heartbeats, backoff, dead letters |
| Fairness and spikes | Ignored | Priorities | Quotas, jitter, autoscaling on queue age |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Consensus and coordination](../../concepts/03-distributing-data/consensus.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)

## References

- Varghese and Lauck, "Hashed and Hierarchical Timing Wheels", SOSP 1987. https://dl.acm.org/doi/10.1145/41457.37504
- Kleppmann, "How to do distributed locking" (fencing tokens), 2016. https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- Verma et al., "Large-scale cluster management at Google with Borg", EuroSys 2015. https://research.google/pubs/large-scale-cluster-management-at-google-with-borg/
- Temporal documentation, "Workflows". https://docs.temporal.io/workflows
