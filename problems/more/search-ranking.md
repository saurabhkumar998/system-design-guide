# Design search ranking

> Tier: More problems · Difficulty: hard · Concepts: [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [vectors and ANN search](../../concepts/08-specialised/vectors-ann.md), [caching](../../concepts/04-performance/caching.md), [sharding](../../concepts/03-distributing-data/sharding.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** for every query, find the few most useful documents among billions and order them well in about 200 ms, using a staged pipeline of retrieval and increasingly expensive rankers, trained and evaluated from clicks and human judgements.

<!-- anim: sr-weights -->

## 1. Clarify requirements

**Functional**

- Query understanding: spelling, synonyms, language, intent.
- Retrieve candidates lexically (keywords) and semantically (meaning).
- Rank by relevance plus quality, freshness, popularity and personal context.
- Snippets and highlighting; filters and facets.
- Evaluate changes offline (judged sets) and online (A/B tests).

**Non-functional**

- 20K queries per second at peak; p99 under 300 ms end to end.
- Index of 5B documents, sharded; updates visible within minutes for fresh content.
- Ranking changes are measured before launch.

**Out of scope:** crawling and indexing internals (see web crawler and search engine designs), ads.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Queries | 20K per second | Fan out to index shards |
| Candidates | 10K retrieved, 1K light-ranked, 100 deep-ranked per query | Deep ranker: 2M scorings per second |
| Index | 5B documents across 500 shards | 10M documents per shard |
| Logs | 1B queries per day with clicks | Training and evaluation data |

<!-- anim: est-calc -->

## 3. API design

```text
GET /v1/search?q=...&lang=en&filters=...&page=1   -> [{doc_id, title, snippet, url}], facets, query_id
POST /v1/search/events  {query_id, doc_id, type: "click" | "dwell", position, seconds}
Internal: POST /v1/rank  {query_features, candidates: [...]}  -> scores
Offline: judged query sets with relevance labels 0 to 3
```

## 4. Data model

```mermaid
erDiagram
    DOCUMENT {
        string doc_id PK
        string title
        string body_terms
        string embedding
        float quality
        float popularity
        timestamp published_at
    }
    POSTING {
        string term PK
        string doc_id PK
        int term_freq
        string positions
    }
    QUERY_LOG {
        string query_id PK
        string query
        string results
        string ranker_version
    }
    JUDGEMENT {
        string query PK
        string doc_id PK
        int label
    }
    DOCUMENT ||--o{ POSTING : indexed
    QUERY_LOG ||--o{ JUDGEMENT : evaluated
```

## 5. High-level design

```mermaid
flowchart TB
    U[Searchers]:::client --> FE[Search frontend]:::edge --> QU[Query understanding]:::svc
    QU --> BR[Broker: fan out to shards]:::svc
    BR --> SH[(Index shards: inverted index + vector index<br/>light ranker per shard)]:::cache
    BR --> DR[Deep ranker on merged top candidates]:::svc
    DR --> FS[(Document and query features)]:::cache
    DR --> SN[Snippets and rules]:::svc --> U
    U --> LG[[Query and click logs]]:::queue --> TR[Training and offline evaluation]:::svc --> DR
    QC[(Query result cache)]:::cache --> FE
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: sr-flow -->

### Ranking one query

```mermaid
sequenceDiagram
    participant F as Frontend
    participant Q as Query understanding
    participant B as Broker
    participant S as Shards
    participant D as Deep ranker
    F->>Q: raw query
    Q-->>F: corrected terms, embedding, intent
    F->>B: search
    B->>S: retrieve and light-rank in parallel
    S-->>B: top 20 per shard
    B->>D: merged top candidates with features
    D-->>B: final order
    B-->>F: 10 results with snippets
```

1. Query understanding rewrites the query and computes an embedding.
2. The broker fans out to all shards; each retrieves lexical and vector matches and applies a light ranker.
3. The broker merges per-shard results; the deep ranker (for example a cross-encoder over query and document text) reorders the top 100.
4. Rules apply diversity, freshness boosts for newsy queries, and safety.
5. Clicks and dwell are logged with positions and ranker version.
6. Failure path: slow shards are cut off at a deadline (results from the rest are returned); if the deep ranker is overloaded, serve the light ranker's order.

## 6. Deep dives

### Deep dive 1: retrieval

- Inverted index with BM25 for exact terms, rare words and names.
- Vector retrieval for meaning ("cheap flights" matches "low-cost airfare").
- Hybrid: merge both candidate lists (for example reciprocal rank fusion).

<!-- anim: inv-index -->

### Deep dive 2: learning to rank

- Features: text match scores, field matches, document quality, freshness, popularity, click history for the query.
- Train on human judgements and debiased clicks; optimise list metrics like NDCG.
- Staged rankers keep cost proportional to quality.

### Deep dive 3: evaluation

- Offline: judged query sets, NDCG and precision at the top.
- Online: interleaving and A/B tests on clicks, reformulations and abandonment.
- Monitor by query segment (head, tail, navigational, fresh) to catch regressions hidden in averages.

<!-- anim: ab-calc -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[One index]:::svc --> D1[(Single node search)]:::db
    end
    subgraph X100[100x]
      B2[Brokers]:::svc --> S2[(Sharded, replicated index)]:::cache
      B2 --> R2[Deep ranker pool]:::svc
      C2[(Result cache for head queries)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Tail latency from fan-out | Hundreds of shards | Replicas, hedged requests, deadlines |
| Deep ranker cost | Big models | Rank only top 100, batching, cache scores |
| Head query load | Popular queries | Result caching with short TTL |
| Stale index for news | Fresh content | Separate real-time index merged at query time |

<!-- anim: se-tail -->

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Staged ranking | One model on all candidates | Latency and cost |
| Hybrid retrieval | Lexical only or vector only | Each misses what the other finds |
| Judgements plus clicks | Clicks only | Clicks are biased by position and snippets |

## 9. Senior signals

- Describes the retrieval and ranking cascade with sizes.
- Combines lexical and semantic retrieval.
- Knows how to evaluate offline and online, including position bias.
- Handles fan-out tail latency.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify query types, freshness, latency |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Retrieval and sharding |
| 25 to 35 | Ranking stages and features |
| 35 to 45 | Evaluation, tail latency, trade-offs |

**Common mistakes:** one ranking function for every query type; no evaluation plan; ranking all retrieved documents with the most expensive model.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Search | Plus ranking signals | Plus latency, freshness, evaluation |
| Query understanding | None | Spelling | Spelling, synonyms, intent, embedding |
| Retrieval | Scan | Inverted index | Hybrid lexical and vector |
| Ranking | Single score | Weighted signals | Staged learning-to-rank |
| Evaluation | None | A/B | Judgements, NDCG, interleaving, segments |
| Latency | Ignored | Caching | Deadlines, replicas, hedging |
| Feedback | None | Clicks | Debiased clicks plus judgements |

## 12. Concepts used

- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Vectors and ANN search](../../concepts/08-specialised/vectors-ann.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Observability](../../concepts/08-specialised/observability.md)
