# Design a RAG question answering system

> Tier: Arch 75 · Difficulty: medium · Concepts: [vector search and ANN](../../concepts/08-specialised/vectors-ann.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [caching](../../concepts/04-performance/caching.md), [message queues](../../concepts/05-async-events/message-queues.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** a company assistant that answers employees' questions from internal documents by retrieving the most relevant passages and having an LLM write an answer grounded in them, with citations, respecting who may see what.

<!-- anim: rag-chunks -->

## 1. Clarify requirements

**Functional**

- Ingest documents from many sources (wiki, drive, PDFs, tickets, chat), keeping them in sync as they change.
- Ask a question in natural language, optionally as a follow-up in a conversation.
- Answer with citations to source passages; say "I don't know" when sources do not cover it.
- Only use documents the asking user is allowed to read.
- Feedback (helpful or not) and an evaluation loop.

**Non-functional**

- 50K employees, 10M documents (100M chunks); 200 questions per second at peak.
- First token within 2 seconds, full answer within 10.
- New or edited documents searchable within minutes; deleted or restricted documents disappear within minutes.
- Answers must be faithful to sources (low hallucination), measured continuously.

**Out of scope:** training the LLM, document editing tools.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Chunks | 10M docs × 10 chunks | 100M chunks |
| Embeddings | 100M × 1,024 dims × 4 bytes | About 400 GB raw; quantise or shard |
| Updates | 1% of docs a day | 100K docs, 1M chunks re-embedded daily |
| Questions | 200 per second | 200 hybrid searches and reranks per second |
| LLM tokens | 200 × (6 chunks × 400 + 500) input | About 600K input tokens per second at peak |

<!-- anim: llm-capacity -->

## 3. API design

```text
POST /v1/ask      {conversation_id?, question, filters?: {source, date}}
     -> stream {answer_tokens..., citations: [{chunk_id, doc_title, url, snippet}]}
POST /v1/feedback {answer_id, rating, comment}
Ingestion (internal):
POST /v1/sources/{id}/sync     -> crawl or webhook-driven change list
PUT  /v1/documents/{doc_id}    {content, acl_groups, metadata}
DELETE /v1/documents/{doc_id}
```

## 4. Data model

```mermaid
erDiagram
    DOCUMENT {
        string doc_id PK
        string source
        string title
        string url
        string acl_groups
        string content_hash
        timestamp updated_at
    }
    CHUNK {
        string chunk_id PK
        string doc_id FK
        int position
        string heading_path
        string text
        blob embedding
        string acl_groups "copied for filtering"
    }
    ANSWER_LOG {
        string answer_id PK
        string user_id
        string question
        string chunk_ids
        string answer
        string model
        int rating
    }
    DOCUMENT ||--o{ CHUNK : "split into"
```

## 5. High-level design

```mermaid
flowchart TB
    SRC[Source connectors<br/>webhooks and crawls]:::client --> IQ[[Ingestion queue]]:::queue
    IQ --> PR[Parse and chunk<br/>structure aware]:::svc --> EMB[Embedding workers]:::svc
    EMB --> VEC[(Vector index)]:::db
    PR --> KW[(Keyword index BM25)]:::db
    U[User]:::client --> API[Answer service]:::edge
    API --> RW[Query rewrite<br/>from conversation]:::svc
    RW --> VEC
    RW --> KW
    API --> RR[Reranker]:::svc
    API --> LLM[LLM with grounded prompt]:::svc
    API --> CACHE[(Answer cache<br/>per permission set)]:::cache
    API --> LOG[[Answer log]]:::queue --> EV[Evaluation jobs]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: rag-flow -->

### Answering a question

```mermaid
sequenceDiagram
    participant U as User
    participant A as Answer service
    participant V as Vector index
    participant K as Keyword index
    participant R as Reranker
    participant L as LLM
    U->>A: question
    A->>A: rewrite into standalone query, get user groups
    par hybrid retrieval
        A->>V: top 50 by embedding, filter groups
        A->>K: top 50 by BM25, filter groups
    end
    A->>R: merge 100, rerank
    R-->>A: best 6 chunks
    A->>L: instructions, chunks with ids, question
    L-->>U: streamed answer with citations
```

1. Connectors push changes into a queue; parsing keeps document structure (headings, tables), chunks are embedded and written to vector and keyword indexes with the document's permission groups.
2. A question is rewritten into a standalone query using conversation history.
3. Hybrid retrieval runs vector and keyword search in parallel, both filtered by the user's groups, and merges results.
4. A reranker scores question and chunk together and keeps the best few.
5. The LLM answers only from the supplied chunks and cites their ids; the service checks that cited ids exist and links them.
6. Failure path: if retrieval finds nothing above a relevance threshold, the system says it has no source instead of letting the model guess; if the LLM is unavailable, return the top passages as search results.

## 6. Deep dives

### Deep dive 1: retrieval quality

- Chunking: split by structure (sections, paragraphs) to a few hundred tokens with small overlap; store the heading path with each chunk so it carries context.
- Hybrid search: embeddings capture meaning, BM25 catches exact terms (error codes, product names). Merge with reciprocal rank fusion.
- Reranking: a cross-encoder reads question and passage together; it is slower but much more precise, so apply it to the top 50 to 100 only.
- Query rewriting and expansion help follow-ups ("what about contractors?").

<!-- anim: inv-index -->

### Deep dive 2: permissions and freshness

- Copy ACL groups onto every chunk and filter at query time; resolve the user's groups from the identity provider (cached briefly).
- Permission changes and deletions must propagate fast: process them with priority in the ingestion queue and also check permissions again on the final chunks before generating.
- Never cache answers across users with different permissions; key caches by question and permission set, or cache only retrieval results.
- Incremental sync by content hash avoids re-embedding unchanged documents.

### Deep dive 3: grounding and evaluation

- Prompt rules: use only the sources, cite them, say when unsure. Show citations so users can verify.
- Evaluation set: real questions with known answers and source passages. Measure retrieval recall (was the right passage in the top k) separately from answer faithfulness and correctness.
- Use an LLM judge to score faithfulness at scale, calibrated against human ratings.
- Prompt injection: document text is data; strip or isolate instructions found in sources, and never give the answering model tools that can act without checks.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> A1[Script: embed, top 5, prompt]:::svc --> V1[(Single vector store)]:::db
    end
    subgraph X100[100x]
      U2[Users]:::client --> A2[Answer service]:::edge
      A2 --> H2[Hybrid retrieval, sharded indexes]:::db
      A2 --> R2[Reranker pool]:::svc
      A2 --> L2[LLM pool with streaming]:::svc
      Q2[[Ingestion queue with priorities]]:::queue --> W2[Parse and embed workers]:::svc --> H2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Answer quality | Naive chunking, vector only | Structure-aware chunks, hybrid search, reranking |
| Permission leaks | Shared caches, stale ACLs | Filter per user, priority ACL updates, recheck |
| LLM cost and latency | Long prompts | Fewer, better chunks; streaming; caching retrieval |
| Ingestion backlog | Bulk imports | Queue with priorities, autoscaled embedders |
| Silent regressions | Prompt or model changes | Offline eval set and online feedback |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| RAG | Fine-tune the model on documents | Fresh, citable, permission-aware |
| Hybrid retrieval | Vectors only | Exact terms matter in company docs |
| Reranker on top 100 | Rerank everything | Latency and cost |
| Refuse when no source | Always answer | Trust over coverage |
| ACLs copied to chunks | Check permissions after retrieval only | Filtering early keeps top k full of allowed results |

## 9. Senior signals

- Separates retrieval quality from generation quality and measures both.
- Uses hybrid search plus reranking with sensible chunking.
- Enforces permissions at retrieval and handles their freshness.
- Grounds answers with citations and an "I don't know" path.
- Considers prompt injection from document content.
- Plans ingestion as an incremental, prioritised pipeline.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify sources, scale, permissions, freshness |
| 5 to 10 | Estimate chunks, embeddings, tokens |
| 10 to 15 | APIs and data model |
| 15 to 25 | Ingestion and query paths |
| 25 to 33 | Retrieval quality |
| 33 to 40 | Permissions, grounding, evaluation |
| 40 to 45 | Scaling and trade-offs |

**Common mistakes:** fixed-size chunks with no structure; vector search only; ignoring permissions; no evaluation; letting the model answer without sources.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Answer questions | Plus citations | Plus permissions, freshness, faithfulness |
| Ingestion | One-off load | Batch re-index | Incremental, structure-aware, prioritised |
| Retrieval | Vector top 5 | Plus filters | Hybrid, fusion, rerank, query rewrite |
| Generation | Plain prompt | Grounded prompt | Citations, refusal path, streaming |
| Security | Ignored | Auth | ACL filtering, injection defence, cache safety |
| Evaluation | None | Feedback | Retrieval recall plus faithfulness evals |
| Scaling | Ignored | More servers | Sharded indexes, pools, cost control |

## 12. Concepts used

- [Vector search and ANN](../../concepts/08-specialised/vectors-ann.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- Lewis et al., "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks". https://arxiv.org/abs/2005.11401
- Cormack et al., "Reciprocal Rank Fusion outperforms Condorcet and individual rank learning methods" (SIGIR 2009). https://dl.acm.org/doi/10.1145/1571941.1572114
