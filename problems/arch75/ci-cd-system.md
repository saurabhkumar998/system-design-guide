# Design a CI/CD system

> Tier: Arch 75 · Difficulty: medium · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md), [distributed file systems](../../concepts/07-storage/distributed-file-systems.md), [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** a service that turns every code push into a graph of build and test jobs, runs them on a fleet of isolated runners, stores the outputs, and promotes the exact tested artifact to production with safe rollouts.

<!-- anim: ci-dag -->

## 1. Clarify requirements

**Functional**

- Trigger pipelines on push, pull request, tag, schedule or manual run.
- Pipeline defined as code in the repository: jobs, dependencies, matrix builds, caches, secrets, approvals.
- Run jobs in isolated environments (containers or VMs); stream logs live.
- Store artifacts (images, binaries, test reports) and report status back to the pull request.
- Deploy: promote artifacts through environments with canary, automatic rollback and manual approval gates.

**Non-functional**

- 10,000 engineers, 50,000 pipeline runs a day, 500,000 jobs a day; peaks at 3x during working hours.
- Queue wait under 30 seconds at p95; logs visible within 2 seconds.
- A pipeline is never lost and never silently runs twice; jobs survive runner failure by retrying.
- Strong isolation: untrusted pull-request code cannot read production secrets.

**Out of scope:** the git host itself, code review UI, writing the build tools.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Jobs | 500K a day, 3x peak | About 6 jobs per second at average, 18 at peak starts |
| Concurrent jobs | 18 per second × 10 min average | About 11,000 runners busy at peak |
| Logs | 500K × 2 MB | 1 TB a day |
| Artifacts | 50K runs × 500 MB | 25 TB a day, so retention and dedup matter |
| Cache | Dependency and layer caches | Tens of TB, hit rate drives build time |

The scheduler's load (tens of jobs per second) is small. The cost is in compute minutes and storage, so caching and right-sizing runners matter more than scheduler throughput.

<!-- anim: est-calc -->

## 3. API design

```text
POST /webhooks/git                      {event: push|pull_request, repo, ref, sha, delivery_id}
POST /pipelines/{repo}/runs             {ref, sha, params}             -> {run_id}
GET  /runs/{run_id}                     -> {status, jobs: [{id, status, attempt, runner}]}
GET  /jobs/{job_id}/logs?from_offset=   -> streamed log chunks
POST /runs/{run_id}/cancel
Runner protocol:
POST /runners/lease    {labels: [linux, x64, gpu?]}  -> {job, lease_id, ttl}
POST /leases/{id}/heartbeat
POST /leases/{id}/complete  {status, artifacts, exit_code}
Deploy:
POST /deployments  {service, artifact_digest, env, strategy: canary}
```

## 4. Data model

```mermaid
erDiagram
    PIPELINE_RUN {
        string run_id PK
        string repo
        string sha
        string trigger "push, pr, schedule"
        string status
        timestamp created_at
    }
    JOB {
        string job_id PK
        string run_id FK
        string name
        string depends_on "list of job names"
        string status "pending, queued, running, passed, failed"
        int attempt
    }
    LEASE {
        string lease_id PK
        string job_id FK
        string runner_id
        timestamp expires_at
    }
    ARTIFACT {
        string digest PK "sha256"
        string run_id FK
        string kind "image, binary, report"
        string location
    }
    DEPLOYMENT {
        string deploy_id PK
        string service
        string artifact_digest FK
        string env
        string state "canary, full, rolled_back"
    }
    PIPELINE_RUN ||--o{ JOB : contains
    JOB ||--o{ LEASE : "attempts"
    PIPELINE_RUN ||--o{ ARTIFACT : produces
    ARTIFACT ||--o{ DEPLOYMENT : "deployed as"
```

## 5. High-level design

```mermaid
flowchart TB
    GH[Git host]:::client -->|webhook| WH[Webhook receiver<br/>dedup by delivery id]:::edge
    WH --> CTL[Pipeline controller<br/>parse config, build job graph]:::svc
    CTL --> DB[(Runs and jobs DB)]:::db
    CTL --> Q[[Job queues per runner label]]:::queue
    Q --> R1[Runner pool linux]:::svc
    Q --> R2[Runner pool gpu and mac]:::svc
    R1 --> CACHE[(Build cache)]:::cache
    R1 --> ART[(Artifact registry)]:::db
    R1 --> LOG[Log service]:::svc
    LOG --> OBJ[(Object storage)]:::db
    R1 --> CTL
    CTL --> CHK[Status reporter]:::edge --> GH
    CTL --> CD[Deploy orchestrator<br/>canary and rollback]:::svc
    CD --> ART
    CD --> K8S[Production clusters]:::svc
    SEC[Secrets broker<br/>short-lived tokens]:::edge --> R1
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ci-flow -->

### A job's life

```mermaid
sequenceDiagram
    participant C as Controller
    participant Q as Job queue
    participant R as Runner
    participant A as Artifact registry
    C->>Q: enqueue build (run 912)
    R->>Q: lease job, labels linux x64
    Q-->>R: job build, lease 10 min
    loop every 30 s
        R->>Q: heartbeat
    end
    R->>A: push image by digest
    R->>C: complete, passed
    C->>Q: enqueue tests and package
```

1. The webhook receiver stores the event keyed by its delivery id, so a repeated webhook does not start a second run.
2. The controller reads the pipeline file at that exact commit, builds a dependency graph and writes all jobs as pending in one transaction.
3. Jobs whose parents have passed move to a queue for their runner label (linux, gpu, mac). Runners pull work; nothing pushes to them.
4. A runner takes a lease with a time limit and heartbeats. It runs the job in a fresh container, restores caches, and uploads artifacts by content hash.
5. On completion the controller updates the job and queues children. When all required jobs pass, it reports a green check and hands the artifact digest to the deploy orchestrator.
6. Failure path: if heartbeats stop, the lease expires and the job is re-queued as attempt 2. A late completion from the old attempt is rejected because its lease id no longer matches.

## 6. Deep dives

### Deep dive 1: scheduling and the runner fleet

- Pull model: runners ask for jobs matching their labels. This scales simply and lets runners live in different networks (on-prem, cloud, a customer's VPC).
- Fairness: one team's 2,000-job monorepo run must not starve others. Use per-team queues with weighted fair scheduling and per-team concurrency caps.
- Autoscaling: scale runner pools on queue depth and wait time; keep a warm pool for fast starts; use spot instances for interruptible jobs, since retries handle reclaims.
- Ephemeral runners: one job per VM or container, then destroy it. This avoids state leaking between jobs and is the main security control.

<!-- anim: wq-fair -->

### Deep dive 2: making builds fast

- Caching: dependency caches keyed by lockfile hash; container layer caches; remote build caches (content-addressed outputs of build steps) so unchanged modules are not rebuilt.
- Parallelism: split tests into shards balanced by past durations; run independent jobs concurrently (the graph above).
- Monorepos: compute the affected targets from the changed files and run only those.
- Flaky tests: track per-test pass rate, retry once, quarantine known-flaky tests with an owner and a ticket, rather than letting them block everyone.

### Deep dive 3: safe delivery and security

- Build once, deploy the same digest everywhere. Rebuilding for production would deploy something that was never tested.
- Progressive rollout: canary a small share, compare error rate and latency to the baseline automatically, then expand or roll back. Keep the previous version ready for an instant rollback.
- Supply chain: sign artifacts and record provenance (which commit, which pipeline, which runner built it); the cluster admits only signed images.
- Secrets: pull-request jobs from forks get no secrets. Trusted jobs receive short-lived, scoped tokens through workload identity rather than long-lived keys stored in CI settings.

<!-- anim: auth-flow -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      G1[Git host]:::client --> C1[Single CI server]:::svc --> W1[Few static build agents]:::svc
    end
    subgraph X100[100x]
      G2[Git host]:::client --> WH2[Webhook receivers]:::edge --> C2[Sharded controllers by repo]:::svc
      C2 --> Q2[[Queues per label and team]]:::queue --> P2[Autoscaled ephemeral runner pools]:::svc
      P2 --> RC2[(Remote build cache)]:::cache
      P2 --> AR2[(Artifact registry with retention)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Queue wait | Morning push peak | Autoscale on wait time, warm pools |
| One team floods the queue | Huge monorepo runs | Per-team fair share and caps |
| Build time | Large repos | Remote cache, affected-target builds, test sharding |
| Artifact storage | 25 TB a day | Content-addressed dedup, retention by branch |
| Log storage and tailing | Thousands of live jobs | Chunked logs to object storage, live tail via pub/sub |
| Controller state | Many runs | Shard by repo; DB is the source of truth |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Runners pull jobs | Controller pushes to agents | Works across networks, simple backpressure |
| Leases with heartbeats | Assume runners finish | Recovers from lost machines automatically |
| Ephemeral runners | Long-lived shared agents | Isolation and reproducibility, at some start-up cost |
| Build once, promote digest | Rebuild per environment | Deploy exactly what was tested |
| Retry with at-least-once | Exactly-once job execution | Simpler; jobs are designed to be re-runnable |

## 9. Senior signals

- Models the pipeline as a DAG stored durably, not as an in-memory script.
- Uses leases and heartbeats, and handles stale completions from old attempts.
- Brings up fairness between teams and autoscaling on queue wait.
- Treats caching, sharding and affected-target builds as the main speed levers.
- Separates trust levels: fork PRs get no secrets, runners are ephemeral, artifacts are signed.
- Builds once and promotes the same digest with canary and automatic rollback.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify triggers, scale, isolation needs, deploy scope |
| 5 to 10 | Estimate jobs, runners, logs, artifacts |
| 10 to 15 | APIs, runner protocol, data model |
| 15 to 25 | Controller, queues, runners, lease lifecycle |
| 25 to 33 | Speed: caching, parallelism, flaky tests |
| 33 to 40 | Deploy pipeline and security |
| 40 to 45 | Scaling and trade-offs |

**Common mistakes:** pushing jobs to agents with no failure detection; ignoring duplicate webhooks; rebuilding for production; letting PR code read secrets; no per-team fairness.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Run builds | Plus tests and deploys | Plus isolation, fairness, latency targets |
| Pipeline model | Script | Ordered stages | Durable DAG, matrix, conditions |
| Scheduling | One agent | Queue | Labelled queues, leases, fair share, autoscaling |
| Failure handling | Ignored | Manual retry | Lease expiry, attempts, stale completion rejection |
| Speed | Ignored | Bigger machines | Caches, shards, affected targets |
| Delivery | Script deploy | Staging then prod | Same digest, canary, auto rollback |
| Security | Ignored | Secrets in settings | Ephemeral runners, short-lived tokens, signing |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Distributed file systems](../../concepts/07-storage/distributed-file-systems.md)
- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- Google, "Bazel remote caching". https://bazel.build/remote/caching
- SLSA, "Supply-chain Levels for Software Artifacts". https://slsa.dev/
- Google SRE Workbook, "Canarying Releases". https://sre.google/workbook/canarying-releases/
