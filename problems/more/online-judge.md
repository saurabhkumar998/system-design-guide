# Design an online judge

> Tier: More problems · Difficulty: medium · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [security basics](../../concepts/08-specialised/security-basics.md), [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md)

**In one line:** a coding platform where users submit solutions that are compiled and run against hidden tests in secure sandboxes, with fair timing, live verdicts, and contests where tens of thousands submit at once.

<!-- anim: oj-queue -->

## 1. Clarify requirements

**Functional**

- Browse problems; submit code in many languages; get a verdict (Accepted, Wrong Answer, Time Limit, Memory Limit, Runtime Error, Compile Error) with time and memory used.
- Contests: start and end times, live scoreboard with penalties, freeze in the last hour.
- Submission history; "run" against custom input.

**Non-functional**

- 50K contestants in a large contest; up to 2K submissions per minute at the end.
- Verdict within 10 seconds normally, under 1 minute at peak.
- Secure: user code must not escape, reach the network, read tests or affect other runs.
- Fair, repeatable timing: the same code should get the same verdict.

**Out of scope:** problem authoring tools, plagiarism detection (mention), editorial content.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Peak submissions | 2K per minute | About 33 per second |
| Judge time | 40 tests × up to 2 s, about 6 s average | 200 cores busy at peak |
| Daily practice | 1M submissions a day | About 12 per second average |
| Test data | 5K problems × 50 MB | 250 GB, cached on judge machines |
| Scoreboard reads | 50K users refreshing | Push updates, cache the board |

<!-- anim: est-calc -->

## 3. API design

```text
POST /api/submissions     {problem_id, language, source, contest_id?}  -> {submission_id, status: queued}
GET  /api/submissions/{id}                                            -> {status, verdict, time_ms, memory_kb, failed_test?}
WS   /ws/submissions      (verdict pushes for the user)
GET  /api/contests/{id}/scoreboard?page=
POST /api/run             {language, source, stdin}                   (custom input, lower priority)
```

## 4. Data model

```mermaid
erDiagram
    PROBLEM {
        string problem_id PK
        int time_limit_ms
        int memory_limit_mb
        string tests_ref "object storage, versioned"
    }
    SUBMISSION {
        string submission_id PK
        string user_id
        string problem_id FK
        string contest_id
        string language
        string source_ref
        string status "queued, judging, done"
        string verdict
        int time_ms
        int memory_kb
        timestamp submitted_at
    }
    CONTEST {
        string contest_id PK
        timestamp starts_at
        timestamp ends_at
        timestamp freeze_at
    }
    SCORE {
        string contest_id PK
        string user_id PK
        int solved
        int penalty_minutes
    }
    PROBLEM ||--o{ SUBMISSION : receives
    CONTEST ||--o{ SCORE : ranks
```

## 5. High-level design

```mermaid
flowchart TB
    U[Users]:::client --> API[Submission API<br/>rate limits]:::svc
    API --> DB[(Submissions DB)]:::db
    API --> Q[[Judge queues<br/>contest, practice, custom run]]:::queue
    Q --> J[Judge workers<br/>sandbox per test run]:::svc
    J --> TC[(Test data<br/>object storage, local cache)]:::cache
    J --> DB
    J --> EV[[Verdict events]]:::queue
    EV --> WS[WebSocket gateway]:::edge --> U
    EV --> SB[Scoreboard service]:::svc --> RZ[(Sorted sets per contest)]:::cache
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: oj-flow -->

### A submission's path

```mermaid
sequenceDiagram
    participant U as User
    participant A as API
    participant Q as Queue
    participant J as Judge
    participant S as Scoreboard
    U->>A: submit
    A->>A: store source, status queued
    A->>Q: enqueue with contest priority
    Q->>J: lease
    J->>J: compile, run tests in sandbox, stop at first failure
    J->>A: verdict, time, memory
    A-->>U: push verdict
    J-)S: verdict event updates score
```

1. The API stores the submission and queues it; separate queues give live contests priority over practice and custom runs.
2. A judge worker leases the job, fetches test data from its local cache, compiles in a sandbox, then runs each test in a fresh sandbox with CPU time and memory limits.
3. It stops at the first failing test (for most verdict types), records the verdict and publishes an event.
4. The user gets the verdict over WebSocket; the scoreboard service updates scores in a sorted set.
5. Failure path: a worker crash expires the lease and another worker re-judges; writes are keyed by submission id so a duplicate verdict is harmless.

## 6. Deep dives

### Deep dive 1: the sandbox

- Isolation layers: containers or microVMs, namespaces (no network, private filesystem), cgroups (memory, process count, CPU), seccomp filters for system calls, read-only root, unprivileged user.
- Limits: CPU time measured by the kernel, memory peak from cgroups, output size caps, wall-clock timeout as a backstop.
- Fresh sandbox per run (or reset from a snapshot) so nothing carries over.
- Test data is mounted read-only only for the checker, not readable by user code; outputs are compared by a separate checker process (exact, tolerance, or special judge).

### Deep dive 2: fairness and repeatability

- Pin each run to a dedicated core, disable turbo boost or use the same machine type, and avoid running too many jobs per machine (noisy neighbours change timing).
- Measure CPU time, not wall time; re-run near-limit results to confirm.
- Language multipliers or per-language limits for slower runtimes.
- Rejudge: when tests change, re-queue affected submissions at low priority.

### Deep dive 3: contest peaks and the scoreboard

- The last minutes bring a surge; pre-scale judges before the end, and prioritise contest submissions over practice.
- Show "queued" immediately so users know the submission is safe.
- Scoreboard: a sorted set per contest keyed by score (solved count high, penalty low); pages served from cache; push updates in batches every few seconds.
- Freeze: after the freeze time, keep computing true scores but publish only the frozen board until the reveal.

<!-- anim: redis-leaderboard -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> A1[App + judge on one server]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      U2[Users]:::client --> A2[API fleet]:::svc --> Q2[[Priority queues]]:::queue
      Q2 --> J2[Autoscaled judge pools per language]:::svc --> T2[(Cached test data)]:::cache
      J2 --> E2[[Verdict events]]:::queue --> S2[Scoreboard and WebSockets]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Judge capacity | Contest end | Pre-scale, priority queues, stop at first failure |
| Timing noise | Shared machines | Dedicated cores, CPU time, re-run near limits |
| Test data fetches | Many workers | Local caches keyed by test version |
| Scoreboard load | Everyone refreshing | Sorted sets, cached pages, batched pushes |
| Sandbox escape attempts | Always | Layered isolation, no network, fresh sandboxes |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Async queue with push | Synchronous judging in the request | Absorbs spikes, no timeouts |
| Sandbox per test run | One sandbox per submission | Isolation between tests, some overhead |
| Stop at first failure | Run all tests | Saves capacity; full runs only when needed |
| CPU time limits | Wall-clock only | Fair under load |
| Priority for contests | Single FIFO | Contest fairness |

## 9. Senior signals

- Treats user code as hostile and layers isolation.
- Talks about timing fairness and repeatability.
- Uses priority queues and pre-scaling for contest peaks.
- Makes judging retry-safe with leases and idempotent writes.
- Designs the scoreboard with sorted sets and freeze rules.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify verdicts, languages, contests, scale |
| 5 to 10 | Estimate peak submissions and cores |
| 10 to 15 | API and data model |
| 15 to 25 | Queue and judge pipeline |
| 25 to 35 | Sandbox and fairness |
| 35 to 45 | Contest peaks, scoreboard, trade-offs |

**Common mistakes:** running code on the web server; no network isolation; wall-clock limits on busy machines; synchronous judging; scoreboard computed by querying all submissions.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Run code | Plus verdicts | Plus contests, limits, fairness |
| Pipeline | Synchronous | Queue | Priority queues, leases, events |
| Sandbox | None | Container | Layered isolation, fresh per run, checker separation |
| Fairness | Ignored | Time limits | CPU time, pinned cores, re-runs |
| Peaks | Ignored | Autoscale | Pre-scale, priorities, early stop |
| Scoreboard | SQL query | Cache | Sorted sets, freeze, batched push |
| Reliability | Ignored | Retries | Idempotent verdicts, rejudge flow |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)
- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)

## References

- Linux man pages, "cgroups(7)". https://man7.org/linux/man-pages/man7/cgroups.7.html
- Linux man pages, "seccomp(2)". https://man7.org/linux/man-pages/man2/seccomp.2.html
