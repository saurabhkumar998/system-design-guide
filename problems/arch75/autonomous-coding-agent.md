# Design an autonomous coding agent

> Tier: Arch 75 · Difficulty: hard · Concepts: [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md), [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md), [security basics](../../concepts/08-specialised/security-basics.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** a service that takes a task such as "fix this issue", runs an LLM-driven loop that reads code, edits files and runs tests inside an isolated sandbox, and delivers a pull request for human review, safely, within a budget, for thousands of tasks at once.

<!-- anim: ag-compound -->

## 1. Clarify requirements

**Functional**

- Accept tasks from issues, chat or API: repository, goal, constraints.
- Run an agent loop: plan, use tools (search, read, edit, run commands, run tests), observe results, repeat.
- Deliver a branch and pull request with a summary and test evidence; accept review comments and iterate.
- Show live progress and a full transcript; let a human stop or steer the run.

**Non-functional**

- 10K tasks a day, up to 1K running at once; each run minutes to an hour.
- Strong isolation: agent code execution cannot reach production, other tenants or secrets it was not given.
- Runs survive crashes and resume; no tool action with side effects is repeated by accident.
- Bounded cost per task (tokens, compute time).

**Out of scope:** training the model, the code review tool itself.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Concurrent runs | 1K | 1K sandbox VMs or containers |
| Steps per run | About 50 model calls | 50K model calls per 1K runs, spread over an hour |
| Tokens | 50 steps × 30K context | 1.5M input tokens per run, prefix caching essential |
| Sandbox | 2 vCPU, 4 GB, 20 GB disk | 2K vCPUs at peak |
| Transcripts | 10K × 2 MB | 20 GB a day |

<!-- anim: llm-capacity -->

## 3. API design

```text
POST /v1/tasks         {repo, base_ref, goal, constraints, budget: {max_steps, max_cost, max_minutes}}  -> {task_id}
GET  /v1/tasks/{id}    -> {status, step, cost_so_far, pr_url?}
GET  /v1/tasks/{id}/events     (stream of steps for the UI)
POST /v1/tasks/{id}/message    {text}       (human steering)
POST /v1/tasks/{id}/cancel
Tool interface (runtime ↔ sandbox):
exec {cmd, timeout}  read_file {path}  write_file {path, content}  search {pattern}  run_tests {target}
```

## 4. Data model

```mermaid
erDiagram
    TASK {
        string task_id PK
        string repo
        string goal
        string status "queued, running, waiting_human, done, failed"
        string budget
        string pr_url
    }
    STEP {
        string task_id PK
        int seq PK
        string kind "model_call, tool_call, observation"
        string payload_ref
        int tokens
        timestamp at
    }
    CHECKPOINT {
        string task_id PK
        int seq PK
        string sandbox_snapshot_ref
        string diff_ref
    }
    SANDBOX {
        string sandbox_id PK
        string task_id FK
        string state
        string network_policy
    }
    TASK ||--o{ STEP : records
    TASK ||--o{ CHECKPOINT : saves
    TASK ||--|| SANDBOX : uses
```

## 5. High-level design

```mermaid
flowchart TB
    SRC[Issue tracker, chat, API]:::client --> TQ[[Task queue]]:::queue
    TQ --> RT[Agent runtime workers<br/>the loop, budgets, policies]:::svc
    RT --> GW[Model gateway<br/>routing, caching, quotas]:::edge --> LLM[LLM providers]:::svc
    RT --> SBX[Sandbox fleet<br/>microVMs with repo clone]:::svc
    SBX --> MIR[(Package mirror<br/>only allowed egress)]:::cache
    RT --> ST[(Run store<br/>steps, checkpoints)]:::db
    RT --> GH[Git host<br/>branch and PR via scoped token]:::client
    RT --> EV[[Event stream]]:::queue --> UI[Live UI and audit]:::client
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ag-flow -->

### One step of the loop

```mermaid
sequenceDiagram
    participant R as Runtime
    participant M as Model
    participant S as Sandbox
    participant D as Run store
    R->>M: transcript so far plus tools
    M-->>R: tool call run_tests on parser
    R->>R: check policy and budget
    R->>D: record step 23 intent
    R->>S: exec pytest tests/parser
    S-->>R: exit 1, output truncated to 8 KB
    R->>D: record observation
```

1. A task is queued; a runtime worker claims it, creates a sandbox from a cached base image with the repository cloned, and records the start.
2. Each loop step sends the transcript and tool definitions to the model, receives a tool call, checks it against policy and budget, executes it in the sandbox and returns the (truncated) output.
3. Every step is persisted before and after execution, and checkpoints (diff plus sandbox snapshot) are taken periodically.
4. The agent runs tests and linters to verify; when done, the runtime pushes a branch with a scoped token and opens a pull request with a summary.
5. Humans can watch, send a message, or cancel; review comments become a new task iteration.
6. Failure path: if the worker crashes, another resumes from the last checkpoint, replaying recorded tool results rather than re-running commands; if budgets run out, the run stops with a summary and a draft branch.

## 6. Deep dives

### Deep dive 1: sandboxing and permissions

- Run code in microVMs or hardened containers, one per task, destroyed afterwards.
- Network: deny by default; allow only package mirrors and the git host through a proxy; no access to internal services or metadata endpoints.
- Credentials: the sandbox never holds the git token; the runtime pushes on its behalf with a token scoped to one repository and branch prefix.
- Policy checks on tool calls: block destructive commands outside the workspace, cap output sizes, time out long commands.

### Deep dive 2: context management for long runs

- Transcripts grow beyond the context window; keep the system prompt and task stable (cacheable prefix), summarise old steps, and keep recent tool outputs in full.
- Give the agent tools that return focused information (search with line numbers, read file ranges) instead of dumping whole files.
- A repository map (files, key symbols) gives orientation cheaply.
- Prefix caching on the model gateway makes repeated long prompts affordable.

<!-- anim: aca-context -->

### Deep dive 3: reliability and evaluation

- Durable execution: steps and results are recorded so a resumed run is deterministic up to the crash point.
- Idempotent side effects: pushing a branch and opening a PR use task-derived ids so retries do not create duplicates.
- Verification gates: tests must run and pass (or the failure must be explained) before a PR is opened.
- Evaluation: a benchmark of real past issues with hidden tests, run on every model or prompt change; online, track merge rate, review comments and reverts.

<!-- anim: idempotent-retry -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Developer]:::client --> L1[Local agent script]:::svc --> M1[LLM API]:::edge
    end
    subgraph X100[100x]
      Q2[[Task queue with per-org fairness]]:::queue --> W2[Runtime workers]:::svc
      W2 --> G2[Model gateway with prefix cache]:::edge
      W2 --> S2[Warm microVM pools]:::svc
      W2 --> D2[(Durable run store)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Sandbox start time | Cold VMs and big repos | Warm pools, cached base images, shallow clones |
| Model rate limits | Many concurrent runs | Gateway with quotas, fallbacks, prefix caching |
| Runaway loops | Agent stuck | Step, time and cost budgets; loop detection |
| Crashes mid-run | Long tasks | Durable steps, checkpoints, resume |
| Noisy organisations | Bulk task submission | Per-org concurrency limits, fair queues |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Model proposes, runtime executes | Model with direct shell access | Policy, budgets and audit in one place |
| microVM per task | Shared containers | Stronger isolation |
| PR for human review | Auto-merge | Safety and trust |
| Durable step log | In-memory loop | Resumable, auditable, costs storage |
| Summarise old context | Keep everything | Context limits and cost |

## 9. Senior signals

- Separates the deciding model from the executing runtime with policies.
- Designs isolation: per-task sandbox, egress control, scoped credentials outside the sandbox.
- Explains compounding errors and uses tests as verification gates.
- Makes runs durable and side effects idempotent.
- Manages context and cost with budgets and caching.
- Evaluates with a benchmark and real-world merge metrics.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify task sources, autonomy level, scale |
| 5 to 10 | Estimate runs, tokens, sandboxes |
| 10 to 15 | APIs, tool interface, data model |
| 15 to 25 | The loop, runtime and sandbox |
| 25 to 33 | Security and permissions |
| 33 to 40 | Reliability, context, evaluation |
| 40 to 45 | Scaling and trade-offs |

**Common mistakes:** letting the model run commands on a shared machine; giving the sandbox broad credentials; no budgets; no way to resume; no verification before handing off.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Write code | Plus PRs | Plus budgets, isolation, steering, scale |
| Agent loop | Single prompt | Tool loop | Loop with policy checks and verification |
| Isolation | Ignored | Containers | microVMs, egress control, scoped tokens |
| Durability | Ignored | Retry task | Step log, checkpoints, idempotent effects |
| Context and cost | Ignored | Truncation | Summaries, focused tools, prefix cache, budgets |
| Evaluation | None | Manual review | Benchmark plus merge and revert metrics |
| Scaling | Ignored | More workers | Warm pools, gateway quotas, fair queues |

## 12. Concepts used

- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Yao et al., "ReAct: Synergizing Reasoning and Acting in Language Models". https://arxiv.org/abs/2210.03629
- Jimenez et al., "SWE-bench: Can Language Models Resolve Real-World GitHub Issues?". https://arxiv.org/abs/2310.06770
- Firecracker microVMs. https://firecracker-microvm.github.io/
