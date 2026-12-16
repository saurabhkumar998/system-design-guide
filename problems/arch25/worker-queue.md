# Design a background worker queue

> Tier: Arch 25 · Difficulty: medium · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [circuit breaker](../../concepts/06-transactions-resilience/circuit-breaker.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md)

**In one line:** a system like Celery, Sidekiq or SQS plus workers that takes slow tasks off the request path (emails, image resizing, report generation), runs them reliably on a pool of workers, retries failures, and stays fair between tenants.

<!-- anim: wq-flow -->

## 1. Clarify requirements

**Functional**

- Producers enqueue a task: type, payload (or a pointer to it), optional delay, priority and idempotency key.
- Workers pull tasks, run them, and acknowledge success or report failure.
- Retries with exponential backoff, a maximum attempt count, then a dead-letter queue (DLQ) with replay.
- Task status lookup for the producer (queued, running, done, failed) and optional result storage.

**Non-functional**

- 50,000 tasks per second at peak, tasks from 50 ms to 30 minutes.
- No task lost once enqueue returns success; duplicates are tolerated (at-least-once).
- Enqueue latency under 10 ms p99; a task should start within a second when workers are free.
- Fair across tenants: a big batch from one customer must not starve others.

**Out of scope:** cron scheduling (see [job scheduler](job-scheduler.md)), multi-step workflows, the task code itself.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Enqueue throughput | 50k tasks per second × 2 KB | 100 MB/s into the queue |
| Workers needed | 50k per second × 200 ms average | 10,000 busy worker slots (Little's law) |
| Worker machines | 10,000 slots ÷ 32 per machine | About 320 machines, plus headroom |
| Backlog during a 10-minute outage | 50k × 600 | 30M tasks, about 60 GB: the queue must be disk-backed |
| Status records | 4B per day × 200 B, 3-day TTL | About 2.4 TB |

<!-- anim: queue-lag -->

Little's law (busy workers = arrival rate × time per task) is the key formula here: it tells you the pool size and why one slow dependency multiplies the workers you need.

## 3. API design

```text
POST /v1/queues/{queue}/tasks
     {type: "resize_image", payload_ref: "s3://…/9.jpg", priority: "high",
      delay_s: 0, tenant: "acme", idempotency_key: "img-9-v2", max_attempts: 5}
     -> 202 {task_id}
GET  /v1/tasks/{task_id}            -> {state, attempts, result_ref, last_error}

# Worker protocol
POST /v1/queues/{queue}/receive     {max: 10, visibility_s: 60, wait_s: 20}  (long poll)
     -> [{task_id, receipt, payload, attempt}]
POST /v1/tasks/{task_id}/ack        {receipt}
POST /v1/tasks/{task_id}/nack       {receipt, error, retry_after_s}
POST /v1/tasks/{task_id}/extend     {receipt, visibility_s}   (heartbeat)
POST /v1/dlq/{queue}/replay         {filter}
```

Keep payloads small: put big inputs in object storage and pass a reference. The `receipt` ties an ack to one specific delivery, so a slow worker cannot ack a task that was already redelivered to someone else.

## 4. Data model

```mermaid
erDiagram
    QUEUE {
        string name PK
        int visibility_default_s
        int max_attempts
        string dlq_name
    }
    TASK {
        uuid task_id PK
        string queue FK
        string tenant
        string type
        string payload_ref
        int priority
        timestamp visible_at "when it can be received"
        int attempts
        string receipt "current delivery"
        string state "queued, in_flight, done, dead"
        string idempotency_key "unique per tenant"
    }
    TASK_RESULT {
        uuid task_id PK
        string result_ref
        string error
        timestamp finished_at
    }
    QUEUE ||--o{ TASK : holds
    TASK ||--o| TASK_RESULT : has
```

A task is "visible" when `visible_at <= now`. Receiving sets `visible_at = now + visibility` (in flight); acking deletes it; a crash simply lets `visible_at` pass. Delays and retry backoff use the same field, so one mechanism covers all three.

## 5. High-level design

```mermaid
flowchart TB
    P[Producers<br/>web and API servers]:::client --> GW[Queue front end<br/>auth, quotas, dedupe]:::svc
    GW --> B[(Queue storage<br/>partitioned, replicated log or DB)]:::queue
    B --> D[Dispatcher<br/>per-tenant fair scheduling]:::svc
    D --> W[Worker pool<br/>autoscaled on queue age]:::svc
    W -->|ack, nack, extend| GW
    W --> ST[(Result store)]:::db
    W --> EXT[Downstream services<br/>email, storage]:::edge
    B -.max attempts.-> DLQ[[Dead-letter queue]]:::bad
    MON[Metrics: depth, oldest age, failure rate]:::edge -.scale.-> W
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Enqueue, process, retry

```mermaid
sequenceDiagram
    participant P as Producer
    participant Q as Queue
    participant W as Worker
    participant S as Result store
    P->>Q: enqueue with idempotency key
    Q-->>P: 202 task id (after replication)
    W->>Q: receive (long poll), visibility 60 s
    Q-->>W: task and receipt
    W->>Q: extend visibility (heartbeat)
    alt success
        W->>S: write result keyed by task id
        W->>Q: ack with receipt
    else failure
        W->>Q: nack, retry after 2 to the power of attempt seconds
    end
```

1. The producer enqueues. The front end checks the tenant's quota and the idempotency key, writes the task to replicated storage, and only then returns 202.
2. Workers long-poll for tasks. The dispatcher picks the next task fairly across tenants and priorities and hides it for the visibility timeout.
3. The worker heartbeats while running, writes its result keyed by task id, then acks with its receipt.
4. Failure path: on an exception the worker nacks with a backoff; on a crash the visibility timeout expires and the task reappears. After `max_attempts` it moves to the DLQ and an alert fires.

## 6. Deep dives

### Deep dive 1: delivery guarantees and idempotent tasks

- **At-most-once** (delete on receive) loses tasks on crashes. **At-least-once** (delete on ack) is the default. **Exactly-once** is achieved only in effect, by making the task idempotent.
- Idempotency patterns: upsert results by task id; record "task X applied" in the same database transaction as the side effect; pass the idempotency key to downstream APIs (payment providers accept one).
- Watch the "ack after effect" window: if the worker dies after sending the email but before acking, the email goes twice. For emails, keep a sent-log keyed by task id.

<!-- anim: mq-ack -->

### Deep dive 2: retries, poison tasks and downstream outages

- Exponential backoff with full jitter (`random(0, base × 2^attempt)`) stops retries arriving in synchronised waves.
- A **poison task** (always fails) is caught by `max_attempts` and parked in the DLQ with its last error; replay after a fix.
- If a downstream service is down, every task fails and retries pile up. Put a **circuit breaker** around the dependency and pause that task type instead of burning attempts.
- Separate queues per task type so slow report generation cannot block password-reset emails.

<!-- anim: retry-storm -->

### Deep dive 3: fairness and autoscaling

<!-- anim: wq-fair -->

- One shared FIFO lets a tenant who enqueues 1 million tasks delay everyone. Fixes: per-tenant sub-queues with round-robin or weighted fair dispatch, per-tenant concurrency caps, and a priority lane for interactive work.
- Autoscale workers on **age of the oldest task** and queue depth, with a ceiling set by what downstream services can take (backpressure), not on CPU.
- Prefetch carefully: a worker that grabs 100 tasks and then stalls holds them hostage until their visibility expires.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> R1[(Redis list or one SQL table)]:::queue --> W1[A few workers]:::svc
    end
    subgraph X100[100x]
      A2[Apps]:::svc --> F2[Front end with quotas]:::svc --> R2[(Partitioned replicated queue<br/>per type and tenant)]:::queue
      R2 --> W2[Autoscaled worker pools per task type]:::svc
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Single Redis queue | Memory and one-core limit, data loss on crash | Partitioned, replicated, disk-backed queue (SQS, Kafka, RabbitMQ quorum queues) |
| SQL table as queue | Lock contention on "next task" | `SELECT … FOR UPDATE SKIP LOCKED`, or a real broker |
| Slow downstream | Workers all blocked | Circuit breaker, per-type pools, concurrency caps |
| Noisy tenant | Batch floods queue | Fair dispatch, quotas |
| Huge payloads | Queue storage bloat | Payload in object storage, pass reference |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Pull with visibility timeout | Push to workers | Workers take work at their own pace; crashes self-heal |
| At-least-once plus idempotency | At-most-once | Losing tasks is worse than handling duplicates |
| Per-type queues | One queue for everything | Slow work can't block urgent work |
| Payload by reference | Payload inline | Keeps the queue small and fast |
| Scale on oldest-task age | Scale on CPU | Age is what users feel |

## 9. Senior signals

- Uses Little's law to size the worker pool.
- Explains visibility timeouts, receipts and why ack comes after the effect.
- Makes tasks idempotent and names concrete techniques.
- Handles poison tasks, backoff with jitter, and downstream outages with a circuit breaker.
- Addresses multi-tenant fairness and autoscaling signals.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify task types, volume, durations, guarantees |
| 5 to 10 | Estimate throughput and workers with Little's law |
| 10 to 15 | API: enqueue, receive, ack, nack, extend |
| 15 to 25 | High-level design and the visibility-timeout life cycle |
| 25 to 32 | Delivery guarantees and idempotency |
| 32 to 40 | Retries, DLQ, circuit breaking |
| 40 to 45 | Fairness, autoscaling, scaling the storage |

**Common mistakes:** deleting on receive; no DLQ; retries without backoff; one queue for all task types; huge payloads in messages.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Enqueue and run | Plus retries | Plus guarantees, latency, fairness |
| Estimation | None | Throughput | Worker count via Little's law, backlog size |
| Task life cycle | Delete on read | Ack | Visibility timeout, receipts, heartbeats |
| Idempotency | Ignored | Mentioned | Concrete pattern per side effect |
| Failure handling | Ignored | Retries | Backoff with jitter, DLQ, circuit breaker |
| Fairness | Ignored | Priorities | Per-tenant dispatch and caps |
| Scaling | One queue | Partitioned queue | Per-type pools, autoscale on age, backpressure |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [Circuit breaker and retries](../../concepts/06-transactions-resilience/circuit-breaker.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)

## References

- AWS documentation, "Amazon SQS visibility timeout". https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html
- AWS Architecture Blog, "Exponential Backoff and Jitter". https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/
- Sidekiq wiki, "Best practices". https://github.com/sidekiq/sidekiq/wiki/Best-Practices
- PostgreSQL documentation, "SELECT … SKIP LOCKED". https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE
