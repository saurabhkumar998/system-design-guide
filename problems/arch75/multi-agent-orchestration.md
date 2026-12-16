# Design a multi-agent orchestration platform

> Tier: Arch 75 · Difficulty: hard · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [idempotency](../../concepts/05-async-events/idempotency.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** a platform where a supervisor agent breaks a large goal into sub-tasks, runs specialised worker agents in parallel with their own tools and contexts, and combines their results, reliably, within budgets, with every step traceable.

<!-- anim: mao-patterns -->

## 1. Clarify requirements

**Functional**

- Define agents: role instructions, model, tools, permissions, budgets.
- Orchestrate patterns: supervisor with workers, sequential pipelines, parallel fan-out and merge, review loops (one agent checks another).
- Pass messages and artifacts between agents through a shared, structured store.
- Human-in-the-loop approvals for sensitive steps.
- Live view and full trace of every agent call, tool call, cost and decision.

**Non-functional**

- 5K workflows running at once, each with up to 20 agents; runs last minutes to hours.
- Workflows survive process crashes and resume; tool calls with side effects run at most once.
- Per-workflow and per-tenant budgets for tokens, money and time.
- Model provider rate limits must not stall the whole platform.

**Out of scope:** model training, the specific tools' internals.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Agent calls | 5K workflows × 20 agents × 1 call per 20 s | 5K model calls per second |
| Tokens | 5K calls × 20K tokens | 100M input tokens per second, so caching and smaller models matter |
| Workflow events | Each call and tool use recorded | Tens of thousands of writes per second to the event store |
| Artifacts | Docs, code, data between agents | Object storage, referenced by id |

<!-- anim: llm-capacity -->

## 3. API design

```text
POST /v1/agents       {name, instructions, model, tools, budget}
POST /v1/workflows    {template | goal, inputs, budget, approval_policy}   -> {workflow_id}
GET  /v1/workflows/{id}            -> {status, tasks: [{agent, status, cost}]}
GET  /v1/workflows/{id}/trace      -> spans for every agent and tool call
POST /v1/workflows/{id}/approve    {task_id, decision}
POST /v1/workflows/{id}/cancel
Agent to platform (inside the runtime):
spawn_task {agent, input, depends_on}   put_artifact {name, content}   get_artifact {id}   ask_human {question}
```

## 4. Data model

```mermaid
erDiagram
    WORKFLOW {
        string workflow_id PK
        string tenant
        string goal
        string status
        string budget
        float cost_so_far
    }
    TASK {
        string task_id PK
        string workflow_id FK
        string agent
        string depends_on
        string status "pending, running, waiting_approval, done, failed"
        int attempt
        string result_ref
    }
    EVENT {
        string workflow_id PK
        int seq PK
        string task_id
        string kind "model_call, tool_call, result, message"
        string payload_ref
    }
    ARTIFACT {
        string artifact_id PK
        string workflow_id FK
        string producer_task
        string uri
    }
    WORKFLOW ||--o{ TASK : contains
    WORKFLOW ||--o{ EVENT : logs
    WORKFLOW ||--o{ ARTIFACT : stores
```

## 5. High-level design

```mermaid
flowchart TB
    U[User or app]:::client --> API[Workflow API]:::edge
    API --> WE[Durable workflow engine<br/>task graph, timers, retries]:::svc
    WE --> ES[(Event store<br/>append-only history)]:::db
    WE --> TQ[[Task queues per agent type]]:::queue
    TQ --> AW[Agent workers<br/>run one agent loop]:::svc
    AW --> MG[Model gateway<br/>quotas, caching, fallbacks]:::edge
    AW --> TG[Tool gateway<br/>auth, policy, idempotency keys]:::edge
    AW --> AS[(Artifact store)]:::db
    WE --> HITL[Approval inbox]:::client
    AW --> TR[[Traces and cost meter]]:::queue --> OBS[(Observability)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: mao-flow -->

### Fan out and merge

```mermaid
sequenceDiagram
    participant S as Supervisor
    participant W as Workflow engine
    participant A as Worker A
    participant B as Worker B
    S->>W: spawn research A and research B
    W->>A: task A, budget 50K tokens
    W->>B: task B, budget 50K tokens
    A-->>W: result ref art-1
    B-->>W: result ref art-2
    W->>S: both done, refs art-1 and art-2
    S->>S: merge and check against goal
```

1. A workflow starts from a template or a goal; the supervisor agent plans sub-tasks and asks the engine to spawn them with dependencies and budgets.
2. The workflow engine stores every decision as an event and puts ready tasks on queues; agent workers pick them up and run the agent loop.
3. Agents call models through a gateway (quotas, caching, fallback models) and tools through a tool gateway (permissions, idempotency keys, audit).
4. Results are written to the artifact store and referenced by id, so agents exchange short summaries and links rather than whole contexts.
5. The supervisor merges results, may run a reviewer agent, and either finishes or plans another round. Sensitive actions wait for human approval.
6. Failure path: when a worker crashes, the engine re-delivers the task; recorded model and tool results are replayed, so side effects are not repeated. Failed tasks retry with backoff, then escalate to the supervisor or a human.

## 6. Deep dives

### Deep dive 1: when to use many agents

- Multiple agents help when sub-tasks are independent and reading-heavy: each worker uses a fresh context, and they run in parallel.
- They hurt when tasks are tightly coupled: information is lost in handoffs, and total tokens rise.
- Patterns: supervisor and workers for breadth, pipeline for staged work (draft, review, edit), debate or reviewer loops for quality.
- Keep the number of agents small and give each a narrow role, clear output format and its own tools.

### Deep dive 2: durability and exactly-once effects

- Treat a workflow like a durable program: the engine records each step's result, and on recovery it replays the history to rebuild state (event sourcing), then continues.
- Model calls are not deterministic, so their outputs must be recorded, not recomputed.
- Tool calls with side effects (send email, create ticket, pay) carry idempotency keys derived from workflow, task and step; compensations undo earlier steps when a workflow is cancelled (sagas).

<!-- anim: es-replay -->

### Deep dive 3: budgets, backpressure and observability

- Budgets per task and workflow; the gateway refuses calls over budget and the supervisor must re-plan or stop.
- Provider rate limits: token-bucket quotas per tenant in the model gateway, queues with priorities, fallback to other models or regions.
- Loop detection: repeated identical tool calls or no progress for N steps triggers a stop.
- Traces: one trace per workflow with spans for each agent turn, model call (tokens, latency, cost) and tool call, so failures and costs can be explained.

<!-- anim: rl-algos -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[User]:::client --> P1[Single process with agents as functions]:::svc --> M1[LLM API]:::edge
    end
    subgraph X100[100x]
      A2[Workflow API]:::edge --> E2[Sharded workflow engine]:::svc --> ES2[(Event store)]:::db
      E2 --> Q2[[Task queues]]:::queue --> W2[Autoscaled agent workers]:::svc
      W2 --> G2[Model gateway with quotas and caching]:::edge
      W2 --> T2[Tool gateway]:::edge
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Model rate limits | Thousands of parallel agents | Gateway quotas, priority queues, fallbacks |
| Token cost | Large fan-outs | Budgets, summaries between agents, smaller models for workers |
| Crashes | Long workflows | Durable event history, replay, task re-delivery |
| Runaway loops | Agents ping-ponging | Step budgets, loop detection, supervisor limits |
| Debugging | Many agents | Distributed traces with cost per span |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Durable workflow engine | Agents calling each other directly | Recovery, visibility, budgets |
| Artifacts by reference | Pass full contexts | Smaller prompts, clearer contracts |
| Supervisor plans dynamically | Only fixed pipelines | Flexibility, with templates for common flows |
| Recorded model outputs | Re-run on recovery | Non-deterministic outputs would diverge |
| Human approval gates | Full autonomy | Safety for irreversible actions |

## 9. Senior signals

- Says when multi-agent helps and when one agent is better.
- Uses a durable workflow engine with recorded history.
- Makes side effects idempotent and compensable.
- Controls cost with budgets and rate limits at a gateway.
- Designs agent contracts: narrow roles, structured outputs, artifacts by reference.
- Builds traces that explain behaviour and cost.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify use cases, scale, autonomy, approvals |
| 5 to 10 | Estimate calls, tokens, events |
| 10 to 15 | API and data model |
| 15 to 25 | Engine, queues, workers, gateways |
| 25 to 33 | Patterns and agent contracts |
| 33 to 40 | Durability, idempotency, budgets |
| 40 to 45 | Observability, scaling, trade-offs |

**Common mistakes:** agents chatting freely with no structure; in-memory orchestration; re-running side effects on retry; no budgets; no trace of who decided what.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Many agents | Plus tools | Plus budgets, approvals, durability, tracing |
| Patterns | One pattern | Supervisor | Chooses pattern by task coupling, knows costs |
| Orchestration | Direct calls | Queue | Durable engine with event history |
| Side effects | Ignored | Retries | Idempotency keys, compensation |
| Cost control | Ignored | Per-call limits | Budgets, quotas, fallbacks, loop detection |
| Observability | Logs | Per-agent logs | Traces with cost and decisions |
| Scaling | Ignored | More workers | Sharded engine, gateways, autoscaling |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Anthropic, "Building effective agents". https://www.anthropic.com/research/building-effective-agents
- Temporal, "Durable execution". https://docs.temporal.io/
- Wu et al., "AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation". https://arxiv.org/abs/2308.08155
