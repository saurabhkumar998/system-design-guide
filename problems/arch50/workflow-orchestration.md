# Design a workflow orchestration engine

> Tier: Arch 50 · Difficulty: hard · Concepts: [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md), [event sourcing](../../concepts/05-async-events/event-sourcing-cqrs.md), [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md), [sharding](../../concepts/03-distributing-data/sharding.md)

**In one line:** build a system like Temporal, AWS Step Functions or Airflow that runs long, multi-step business processes (order fulfilment, onboarding, data pipelines) reliably for minutes to months, retrying steps, waiting on timers and surviving any machine crash.

<!-- anim: wf-flow -->

## 1. Clarify requirements

Two flavours exist; ask which: **business workflows** (per-entity, event-driven, millions running at once: "order 51 waits 3 days, then...") and **data pipelines** (scheduled DAGs of batch jobs). The engine below handles the first and shows the DAG view of the second.

**Functional**

- Define workflows as code (or a DAG): steps (activities), branches, loops, parallel steps, child workflows.
- Durable timers (sleep for days), waiting for external signals ("payment received"), queries of current state.
- Per-step retries with backoff, timeouts, compensation for failed sagas.
- Visibility: list, search and inspect running and finished workflows with their full history.

**Non-functional**

- 10M workflows running at once; 50k steps per second.
- Never lose a workflow's progress; each step's result recorded exactly once (steps themselves run at least once).
- Scheduling latency from "step done" to "next step starts" under 100 ms.
- Workers are plain services the users run; the engine must not run user code.

**Out of scope:** the user's activity code, a visual workflow designer.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Running workflows | 10M × 10 KB history | 100 GB of hot history |
| History writes | 50k steps per second × about 3 events per step | 150k event appends per second |
| Timers | 10M workflows, many sleeping | Millions of pending timers, sharded |
| Task queue throughput | 50k activity tasks + 50k workflow tasks per second | Partitioned task queues |
| Retention | Closed workflows kept 30 days | Archive to object storage |

<!-- anim: wf-dag -->

## 3. API design

```text
# Client
start_workflow(type="OrderWorkflow", id="order-51", input, task_queue="orders")  -> run_id
signal(workflow_id, "PaymentReceived", payload)
query(workflow_id, "status")                -> current state from the running code
cancel(workflow_id) / terminate(workflow_id)

# Workers (long-poll)
poll_workflow_task(task_queue)  -> {workflow_id, history_since_last}
respond_workflow_task(commands: [ScheduleActivity, StartTimer, CompleteWorkflow, ...])
poll_activity_task(task_queue)  -> {activity, input, attempt}
respond_activity_completed(result) | respond_activity_failed(error)
heartbeat_activity(progress)
```

The workflow id is a business key, so starting the same workflow twice is idempotent.

## 4. Data model

```mermaid
erDiagram
    WORKFLOW_EXECUTION {
        string namespace PK
        string workflow_id PK
        string run_id PK
        string type
        string status "running, completed, failed, cancelled"
        bigint next_event_id
        string task_queue
        int shard_id
    }
    HISTORY_EVENT {
        string run_id PK
        bigint event_id PK
        string type "ActivityScheduled, TimerFired, SignalReceived, ..."
        json attributes
        timestamp at
    }
    TIMER {
        int shard_id PK
        timestamp fire_at PK
        string run_id
        string timer_id
    }
    TASK {
        string task_queue PK
        bigint task_id PK
        string run_id
        string kind "workflow or activity"
    }
    WORKFLOW_EXECUTION ||--o{ HISTORY_EVENT : records
```

Each workflow's history is an append-only event log (event sourcing). Mutable execution state, timers and pending tasks for one workflow live on the same shard and are updated in one transaction with the history append.

## 5. High-level design

```mermaid
flowchart TB
    CL[Clients and services]:::client --> FE[Front end<br/>rate limits, routing]:::edge
    FE --> H1[History service shard owner<br/>workflow state machine]:::svc
    H1 --> DB[(Persistence<br/>history, state, timers<br/>sharded by workflow id)]:::db
    H1 --> TQ[[Matching service<br/>task queues]]:::queue
    TQ --> WW[Workflow workers<br/>user code, deterministic]:::svc
    TQ --> AW[Activity workers<br/>side effects]:::svc
    WW -->|commands| FE
    AW -->|results, heartbeats| FE
    H1 --> TM[Timer queue per shard]:::cache
    DB -.closed workflows.-> AR[(Archive + visibility index)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### One step

```mermaid
sequenceDiagram
    participant H as History shard
    participant Q as Task queue
    participant W as Workflow worker
    participant A as Activity worker
    H->>Q: workflow task for order-51
    W->>Q: poll
    Q-->>W: task with new history events
    W->>W: replay code, reach next step
    W->>H: command ScheduleActivity ReserveStock
    H->>H: append event and create activity task in one transaction
    H->>Q: activity task
    A->>Q: poll
    Q-->>A: ReserveStock attempt 1
    A->>H: completed with result
    H->>H: append ActivityCompleted, new workflow task
```

1. Starting a workflow writes the first history event on the shard that owns the workflow id and creates a workflow task.
2. A workflow worker polls, replays the code against history and returns commands (schedule activity, start timer, complete).
3. The history service appends events and creates follow-up tasks or timers atomically.
4. Activity workers run side effects with retries and heartbeats, and report results, which become history events and wake the workflow.
5. Failure path: a worker crash means its task times out and is given to another worker, which replays history; an engine node crash moves shard ownership (by lease) to another node, which loads state from the database.

## 6. Deep dives

### Deep dive 1: durable execution by replay

- Workflow code is a pure function of its history: on every task the worker replays from the start, and SDK calls whose results are already in history return them instantly.
- Hence the determinism rules: no system clock, randomness, threads or direct I/O in workflow code; use SDK-provided time, random and activities.
- Changing code for running workflows needs versioning (patch markers), or replay hits a different path and fails.
- Long histories are trimmed by "continue as new": end the run and start a fresh one with the current state.

<!-- anim: es-replay -->

### Deep dive 2: sharding, consistency and timers

- Workflows are hashed to a fixed number of shards (thousands); each shard is owned by one history node through a lease with a fencing range id, so two nodes never update a shard at once.
- Within a shard, history append + state update + new tasks + timers happen in one database transaction (or the transfer-queue pattern), so the engine never loses or duplicates a transition.
- Timers: per-shard queue ordered by fire time, loaded a little ahead into memory. Millions of sleeping workflows cost only rows.

<!-- anim: js-buckets -->

### Deep dive 3: activities, retries and sagas

<!-- anim: tx-saga -->

- Activities execute at least once: an activity may finish its side effect, then crash before reporting. Make them idempotent (pass a key derived from workflow id and step).
- Timeouts: schedule-to-start (no worker picked it up), start-to-close (took too long), heartbeat (worker died mid-way for long activities).
- Sagas are natural: wrap steps with compensations in code; on failure, run compensations in reverse.
- Task queues let different worker fleets (languages, regions, GPU) serve different activities; rate limits per queue protect downstream systems.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[App]:::svc --> D1[(Jobs table + cron + status columns)]:::db
    end
    subgraph X100[100x]
      F2[Front ends]:::edge --> H2[History shards with leases]:::svc --> D2[(Sharded Cassandra or SQL)]:::db
      H2 --> Q2[[Partitioned task queues]]:::queue --> W2[Worker fleets per queue]:::svc
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Hot shard | Many events for one workflow | Limit per-workflow rate, child workflows to fan out |
| Long histories | Months-long loops | Continue-as-new |
| Task queue backlog | Workers too few | Autoscale on schedule-to-start latency |
| Database write load | 150k appends per second | Shard, batch, choose a write-friendly store |
| Code changes | Running workflows replay new code | Versioning and patch markers |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Workflows as code with replay | Hand-written state machines in tables | Readable, testable, full history |
| Engine stores state, workers run code | Engine runs user code | Isolation, any language, user owns compute |
| Shards with leases | Global locks | Scales out, clear ownership |
| At-least-once activities + idempotency | Exactly-once claims | Honest; the only achievable guarantee |
| History per workflow | Shared event log | Fast loads, natural partitioning |

## 9. Senior signals

- Separates orchestration state (engine) from execution (workers).
- Explains replay and why determinism and versioning matter.
- Makes each shard's transitions atomic and owned by one node.
- Designs timers, signals and timeouts explicitly.
- Treats activities as at-least-once and plans idempotency and compensation.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify business workflows vs data DAGs, scale, durations |
| 5 to 10 | Estimate running workflows, event rate, timers |
| 10 to 15 | API: start, signal, query; worker polling |
| 15 to 25 | Architecture: history shards, persistence, task queues, workers |
| 25 to 33 | Replay, determinism, versioning |
| 33 to 40 | Timers, retries, timeouts, sagas |
| 40 to 45 | Scaling, visibility, trade-offs |

**Common mistakes:** a cron job polling a status table; running user code inside the engine; ignoring what happens when code changes; promising exactly-once side effects.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Run steps | Plus retries | Plus timers, signals, scale, durability |
| State model | Status column | Event log | History per workflow with atomic transitions |
| Execution | Engine runs code | Workers | Task queues, polling, replay |
| Determinism | Ignored | Mentioned | Rules plus versioning and continue-as-new |
| Failure handling | Ignored | Retries | Timeouts by kind, heartbeats, shard failover |
| Side effects | Ignored | Retries | Idempotency keys, compensation |
| Scaling | Ignored | Bigger DB | Shards with leases, partitioned queues, timers |

## 12. Concepts used

- [Distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Event sourcing](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)

## References

- Temporal documentation, "Temporal Platform" and "Workflows". https://docs.temporal.io/workflows
- Uber Engineering, "Cadence: The Only Workflow Platform You'll Ever Need". https://www.uber.com/blog/announcing-cadence/
- AWS documentation, "AWS Step Functions". https://docs.aws.amazon.com/step-functions/latest/dg/welcome.html
- Apache Airflow documentation, "Architecture Overview". https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/overview.html
