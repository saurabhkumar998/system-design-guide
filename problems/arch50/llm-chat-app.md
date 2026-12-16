# Design an LLM chat application

> Tier: Arch 50 · Difficulty: medium to hard · Concepts: [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [vectors and ANN](../../concepts/08-specialised/vectors-ann.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [caching](../../concepts/04-performance/caching.md), [load balancing](../../concepts/04-performance/load-balancing.md)

**In one line:** a chat product where millions of people talk to a large language model, with answers streamed word by word, conversation history, document answers, safety checks, and a GPU bill that doesn't sink the company.

<!-- anim: llm-flow -->

## 1. Clarify requirements

**Functional**

- Conversations: send a message, get a streamed reply; list, rename, delete, share conversations.
- Context: the model sees earlier turns of the conversation.
- Optional grounding: answer from uploaded files or a company knowledge base (retrieval-augmented generation).
- Tools: the model can call functions (search, calculator) during a reply.
- Stop generation, regenerate, edit a previous message (branching).
- Plans and limits: free vs paid tiers, per-user rate limits.

**Non-functional**

- Time to first token under 1 second; smooth streaming.
- 10M daily users, 2,000 messages per second at peak.
- High availability; graceful degradation when GPUs are saturated.
- Safety: block disallowed requests and outputs; protect user data; don't train on data without consent.
- Cost: GPU time per message is the dominant cost.

**Out of scope:** training the model itself, fine-tuning pipelines (mention evaluation).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Messages | 10M users × 15 messages a day | 150M a day, about 1,700 per second average, peaks of 5,000 |
| Output tokens | 400 per reply | About 700K output tokens per second at average load |
| Input tokens | 4,000 per request (history + system + documents) | About 7M prompt tokens per second, much of it cacheable |
| Reply time | Prefill plus 400 tokens at about 40 tokens per second | About 10 s of generation per message |
| Concurrent generations | 1,700 per second × 10 s | About 17,000 streams in flight |
| Storage | 150M messages × 2 KB | 300 GB a day of conversation text |

<!-- anim: llm-capacity -->

Concurrent streams × time per reply decides GPU count. Shorter prompts (prompt caching, history trimming), batching, and right-sized models are the main levers.

## 3. API design

```text
POST /conversations                                       -> {conversation_id}
POST /conversations/{id}/messages  {content, parent_message_id, attachments, model_hint}
     -> text/event-stream:
        event: message_start {message_id}
        event: delta {text: "The"}  ... (many)
        event: tool_call {name, args}  /  event: tool_result
        event: message_end {usage: {input_tokens, output_tokens}, stop_reason}
POST /conversations/{id}/messages/{mid}/stop
GET  /conversations?cursor=...            GET /conversations/{id}  (tree of messages)
POST /files                                -> {file_id}  (chunked, embedded for retrieval)
```

Streaming uses server-sent events over HTTP: one direction, simple to proxy, resumable with the last event id.

## 4. Data model

```mermaid
erDiagram
    CONVERSATION {
        uuid conversation_id PK
        uuid user_id
        string title
        timestamp updated_at
        string model
    }
    MESSAGE {
        uuid message_id PK
        uuid conversation_id FK
        uuid parent_message_id "branching tree"
        string role "user, assistant, tool"
        string content
        int input_tokens
        int output_tokens
        string status "streaming, complete, stopped, failed"
    }
    FILE_CHUNK {
        uuid chunk_id PK
        uuid file_id
        uuid owner_id
        string text
        string embedding "vector index"
    }
    USAGE {
        uuid user_id PK
        date day PK
        int messages
        bigint tokens
    }
    CONVERSATION ||--o{ MESSAGE : contains
    MESSAGE ||--o{ MESSAGE : "parent of"
```

Messages form a tree (edits and regenerations create branches); the visible conversation is the path to the selected leaf. Conversations are sharded by user id.

## 5. High-level design

```mermaid
flowchart TB
    U[Web and mobile clients]:::client --> EDGE[Edge: auth, rate limits]:::edge
    EDGE --> CS[Chat service<br/>stateless, SSE streams]:::svc
    CS --> MDB[(Conversations<br/>sharded by user)]:::db
    CS --> SAFE[Safety checks<br/>input and output classifiers]:::svc
    CS --> RAG[Retrieval<br/>vector search over user files]:::cache
    CS --> TOOLS[Tool runners<br/>search, code, calculators]:::svc
    CS --> GW[Model gateway<br/>routing, quotas, prompt cache]:::edge
    GW --> P1[Inference pool region A<br/>continuous batching]:::svc
    GW --> P2[Inference pool region B]:::svc
    CS --> EV[[Usage and feedback events]]:::queue
    EV --> BILL[(Billing and analytics)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### A message with a tool call

```mermaid
sequenceDiagram
    participant U as Client
    participant C as Chat service
    participant G as Model gateway
    participant M as Inference
    participant T as Tool runner
    U->>C: message (SSE opened)
    C->>C: load history, safety check, build prompt
    C->>G: generate with tools
    G->>M: batched request
    M-->>C: tokens ... then tool call weather Pune
    C-->>U: deltas so far
    C->>T: run tool
    T-->>C: 24 C, clear
    C->>G: continue with tool result
    M-->>C: remaining tokens
    C-->>U: deltas, then message end
    C->>C: store reply and usage
```

1. The chat service authenticates, checks limits, saves the user message, and loads the conversation path.
2. It builds the prompt: system instructions, trimmed or summarised history, retrieved passages, tool definitions.
3. The model gateway routes to a model and region with capacity and reuses cached prompt prefixes.
4. Tokens stream back through the gateway to the client as they are generated; tool calls pause generation, run the tool, and continue.
5. Failure path: if the stream breaks, the client reconnects and resumes from the last event id (the service buffers the in-progress reply); if generation fails midway, the partial reply is marked failed and the user can regenerate.

## 6. Deep dives

### Deep dive 1: inference serving and cost

<!-- anim: lb-sim -->

- Generation has two phases: prefill (process the whole prompt, compute-heavy, parallel) and decode (one token at a time, memory-bandwidth bound). Time to first token depends on prefill; streaming speed on decode.
- **Continuous batching** adds and removes requests from the running batch at every step, keeping GPUs busy. Bigger batches raise throughput per GPU but slow each stream; the gateway enforces a latency target per tier.
- **KV cache** memory per request grows with context length and limits batch size; long prompts are expensive twice.
- **Prompt caching** reuses the computed prefix for repeated system prompts and earlier turns of the same conversation, cutting prefill time and cost.
- **Routing:** send simple requests to smaller, cheaper models; reserve the largest model for hard ones or paid tiers.

### Deep dive 2: context, memory and retrieval

<!-- anim: ann-ivf -->

- The context window is finite and costly. Keep the system prompt and recent turns; summarise older turns into a running summary.
- For documents: split into chunks, embed them, store in a vector index with the owner's id, retrieve the top matches for each question, and include them with citations. Filter by owner before ranking, so users never retrieve each other's data.
- Long-term "memory" across conversations is a small store of user-approved facts, retrieved like documents.

### Deep dive 3: overload, safety and streaming at scale

<!-- anim: shed-sim -->

- **Overload:** GPU capacity can't scale in seconds. Use admission control with per-tier priority, short queues with honest "busy" responses, fallbacks to smaller models, and spill-over to other regions.
- **Streaming connections:** tens of thousands of long-lived SSE streams; chat servers are stateless but hold connections, so load balancers must drain gracefully on deploys.
- **Safety:** classify inputs before generation and outputs during streaming (in small windows, so a harmful completion can be stopped), plus rate limits against abuse and prompt injection defences for tool use (tools get least privilege; content from tools is treated as data).

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> A1[App server]:::svc --> M1[Hosted model API]:::edge
    end
    subgraph X100[100x]
      U2[Users]:::client --> C2[Chat service pool]:::svc --> G2[Model gateway<br/>priority, caching, routing]:::edge
      G2 --> S2[Small model pool]:::svc
      G2 --> L2[Large model pools in several regions]:::svc
      C2 --> D2[(Sharded conversations)]:::db
      C2 --> V2[(Vector index)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| GPU capacity | Peaks, launches | Priority admission, smaller-model fallback, multi-region |
| Long prompts | Long chats, big documents | Summaries, retrieval instead of whole files, prompt caching |
| Time to first token | Queueing and prefill | Separate prefill capacity, cached prefixes |
| Connection count | Many concurrent streams | Async servers, graceful draining |
| Conversation reads | Long histories | Store the active path, paginate old turns |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| SSE streaming | WebSockets | One-way stream, simpler infrastructure |
| Retrieval for documents | Put whole files in the prompt | Cheaper and scales to large collections |
| Model routing by difficulty and tier | One model for everything | Cost control |
| Summarise old turns | Send full history | Bounded prompt size |
| Shed load with honest errors | Unbounded queues | Fast feedback beats timeouts |

## 9. Senior signals

- Estimates concurrency from reply time and turns it into GPU counts.
- Explains prefill vs decode, batching, and KV cache limits.
- Uses prompt caching and history management for cost.
- Designs retrieval with per-user isolation.
- Has a clear overload story with priorities and fallbacks.
- Treats safety and prompt injection as part of the architecture.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, latency, tiers, grounding |
| 5 to 10 | Estimate messages, tokens, concurrency |
| 10 to 15 | API with streaming, data model with branching |
| 15 to 25 | Architecture: chat service, gateway, inference, storage |
| 25 to 32 | Serving: batching, caching, routing, cost |
| 32 to 38 | Context and retrieval |
| 38 to 45 | Overload, safety, trade-offs |

**Common mistakes:** waiting for the whole reply before sending; sending entire histories forever; no plan when GPUs are full; mixing users' documents in one index without filtering.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Chat | Plus history | Plus streaming, files, tools, tiers, safety |
| Estimation | None | Messages per second | Tokens, concurrency, GPU count |
| Streaming | Full response | Streaming mentioned | SSE events, resume, stop |
| Serving | Call a model | Batching | Prefill/decode, KV cache, prompt cache, routing |
| Context | Full history | Truncation | Summaries plus retrieval with isolation |
| Overload | Ignored | Rate limits | Priority admission, fallbacks, multi-region |
| Safety | Ignored | Input filter | Input and output checks, injection defences |

## 12. Concepts used

- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Vectors and approximate nearest neighbours](../../concepts/08-specialised/vectors-ann.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)

## References

- Kwon et al., "Efficient Memory Management for Large Language Model Serving with PagedAttention" (vLLM). https://arxiv.org/abs/2309.06180
- Yu et al., "Orca: A Distributed Serving System for Transformer-Based Generative Models" (continuous batching). https://www.usenix.org/conference/osdi22/presentation/yu
- Lewis et al., "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks". https://arxiv.org/abs/2005.11401
