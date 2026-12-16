# Design an AI coding assistant

> Tier: Arch 75 · Difficulty: hard · Concepts: [caching](../../concepts/04-performance/caching.md), [load balancing](../../concepts/04-performance/load-balancing.md), [vector search and ANN](../../concepts/08-specialised/vectors-ann.md), [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** an editor plugin and backend that suggests code inline as developers type and answers chat questions about their codebase, using LLMs on GPUs, fast enough to feel instant and careful with private code.

<!-- anim: aca-context -->

## 1. Clarify requirements

**Functional**

- Inline completions: ghost text at the cursor, accepted with Tab, multi-line when sensible.
- Chat: ask about the code, explain, refactor, write tests, with the repository as context.
- Repository awareness: use definitions and similar code from other files.
- Admin controls: excluded files, which models, data retention, usage reports.

**Non-functional**

- 1M developers; at peak 200K active, each triggering a completion every few seconds: about 50K requests per second after debounce.
- Inline suggestion shown within 300 to 500 ms at p90; chat streams the first token within 1 to 2 seconds.
- Code is confidential: encrypted in transit, not stored or used for training without consent; tenant isolation.
- GPU cost per developer must stay predictable.

**Out of scope:** training the base models, the IDE itself.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Completion requests | 200K active × 1 per 4 s | 50K per second |
| Prompt tokens | 50K × 4K tokens | 200M tokens per second of prefill, mostly cacheable prefixes |
| Output tokens | 50K × 30 tokens | 1.5M tokens per second |
| Cancelled requests | Users keep typing | Often half; cancellation saves GPU |
| Chat | 5% of users at once × 1 request per minute | About 1K per second, long contexts |
| Repo index | 100K repos × 50K chunks × 3 KB | About 15 TB of embeddings and metadata |

<!-- anim: llm-capacity -->

## 3. API design

```text
POST /v1/completions   {request_id, file_path, language, prefix, suffix, related_snippets[], cursor, max_tokens}
     -> stream of tokens (server-sent events or HTTP/2 stream)
POST /v1/completions/{request_id}/cancel
POST /v1/chat          {conversation_id, messages, context_refs: [file, selection, symbol]}  -> stream
POST /v1/telemetry     {request_id, event: shown|accepted|rejected, chars_kept_after_30s}
Repo index:
POST /v1/index/{repo}/sync   {changed_files}   (from the plugin or a git webhook)
```

## 4. Data model

```mermaid
erDiagram
    ORG {
        string org_id PK
        string policy "excluded paths, retention, models"
    }
    USER {
        string user_id PK
        string org_id FK
        string plan
    }
    REPO_CHUNK {
        string repo_id PK
        string chunk_id PK
        string path
        string symbol
        blob embedding
        string commit
    }
    REQUEST_LOG {
        string request_id PK
        string user_id FK
        string model
        int prompt_tokens
        int output_tokens
        int latency_ms
        string outcome "accepted, rejected, cancelled"
    }
    ORG ||--o{ USER : has
    USER ||--o{ REQUEST_LOG : makes
```

## 5. High-level design

```mermaid
flowchart TB
    IDE[Editor plugin<br/>debounce, local context, cache]:::client --> GW[Gateway<br/>auth, quotas, routing]:::edge
    GW --> CTX[Context service<br/>repo index retrieval]:::svc
    CTX --> IDX[(Repo index<br/>symbols and embeddings)]:::db
    GW --> RTR[Model router<br/>small fast model or large model]:::svc
    RTR --> GPU1[Completion model pool<br/>prefix cache, continuous batching]:::cache
    RTR --> GPU2[Chat model pool]:::cache
    GW --> TEL[[Telemetry stream]]:::queue --> AN[(Quality and usage analytics)]:::db
    GIT[Git host webhooks]:::client --> SYNC[Indexer]:::svc --> IDX
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: aca-flow -->

### Inline completion

```mermaid
sequenceDiagram
    participant E as Editor
    participant G as Gateway
    participant C as Context service
    participant M as Model pool
    E->>E: pause 75 ms, check local cache
    E->>G: prefix, suffix, open tabs
    G->>C: related snippets for file
    C-->>G: 4 snippets
    G->>M: prompt, sticky to same GPU for prefix reuse
    M-->>E: streamed tokens
    E->>G: telemetry accepted
```

1. The plugin debounces typing, reuses a cached suggestion if the user typed what it predicted, and gathers prefix, suffix and snippets from open files.
2. The gateway authenticates, enforces org policy and quotas, and adds repository context from the index.
3. The router sends inline completions to a small, fast model and chat to a larger one; requests from the same user go to the same GPU replica to reuse the cached prompt prefix.
4. The model server batches many requests together (continuous batching) and streams tokens back.
5. Cancellations stop generation immediately to free GPU capacity.
6. Failure path: if the completion pool is overloaded, the gateway sheds by lengthening debounce or returning nothing; no suggestion is better than a late one. Chat can queue briefly.

## 6. Deep dives

### Deep dive 1: context assembly

- Order by value: code right before the cursor, code after the cursor (fill-in-the-middle models use both), imports and signatures, then retrieved snippets.
- Retrieval: symbol graph (definitions of called functions), recently edited and open files, and embedding search for similar code; chat uses larger retrieval with reranking.
- Index freshness: the plugin can send local unsaved edits; the server-side index updates from git webhooks.
- Respect exclusions and never send files matching secret patterns.

### Deep dive 2: latency and GPU efficiency

- Time to first token is dominated by prompt processing; prefix caching (keep attention state for a shared prompt prefix) and sticky routing cut it sharply.
- Continuous batching keeps GPUs busy by adding and removing sequences each step.
- Speculative decoding (a small model drafts, the large model verifies) speeds output.
- Capacity planning in tokens per second per GPU, with regional pools close to users.

<!-- anim: lb-sim -->

### Deep dive 3: quality and trust

- Online metrics: acceptance rate, characters kept after 30 seconds, latency; offline: test suites of real completion tasks executed for correctness.
- Post-filters: block suggestions matching known public code when the org asks for it, block secrets, check syntax.
- Privacy: no retention of code by default, encryption, per-tenant isolation in caches and logs, region pinning for data residency.
- Safe rollout: new models go to a small share of traffic and are compared on acceptance and latency.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      E1[Editors]:::client --> A1[API]:::svc --> M1[One GPU pool]:::cache
    end
    subgraph X100[100x]
      E2[Editors with debounce and cache]:::client --> G2[Regional gateways]:::edge
      G2 --> R2[Router with sticky prefix routing]:::svc
      R2 --> P2[Small-model pools]:::cache
      R2 --> P3[Large-model pools]:::cache
      G2 --> I2[(Repo index shards)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| GPU capacity | Peak working hours | Small model for inline, prefix cache, cancellation, regional pools |
| Latency | Long prompts | Prefix caching, sticky routing, token budgets |
| Wasted work | Users keep typing | Debounce, client cache, cancel |
| Index size and freshness | Many large repos | Incremental indexing, shard by repo |
| Noisy users | Scripts or loops | Per-user quotas, rate limits |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Small model for inline | Largest model everywhere | Latency and cost; chat uses the big model |
| Sticky routing | Pure least-load | Prefix cache hits, at some load imbalance |
| Drop late suggestions | Always answer | A late suggestion interrupts typing |
| No code retention by default | Keep for training | Trust and compliance |
| Server-side repo index | Only editor context | Better context, costs storage and sync |

## 9. Senior signals

- Treats latency as the core requirement and budgets it.
- Explains context packing and fill-in-the-middle.
- Uses debounce, client cache and cancellation to cut load.
- Knows prefix caching, continuous batching and sticky routing.
- Defines quality metrics like acceptance and retained characters.
- Addresses privacy, exclusions and tenant isolation.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify inline versus chat, latency, privacy |
| 5 to 10 | Estimate requests and tokens |
| 10 to 15 | APIs and data model |
| 15 to 25 | Request path and context assembly |
| 25 to 33 | GPU serving and latency |
| 33 to 40 | Quality, safety, privacy |
| 40 to 45 | Scaling and trade-offs |

**Common mistakes:** a request on every keystroke; one giant model for everything; ignoring cancellation; no plan for repository context; storing code without consent.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Suggest code | Plus chat | Plus latency targets, privacy, admin policy |
| Client | Request per key | Debounce | Debounce, cache, cancel, local context |
| Context | Current file | Plus open tabs | Retrieval, symbols, budgeted packing |
| Serving | One API | GPU pool | Model routing, batching, prefix cache, sticky |
| Quality | None | Thumbs up | Acceptance, retained chars, offline evals |
| Security | Ignored | TLS | Exclusions, no retention, isolation, residency |
| Scaling | Ignored | More GPUs | Regional pools, quotas, shedding |

## 12. Concepts used

- [Caching](../../concepts/04-performance/caching.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Vector search and ANN](../../concepts/08-specialised/vectors-ann.md)
- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- Bavarian et al., "Efficient Training of Language Models to Fill in the Middle". https://arxiv.org/abs/2207.14255
- Kwon et al., "Efficient Memory Management for Large Language Model Serving with PagedAttention" (vLLM). https://arxiv.org/abs/2309.06180
