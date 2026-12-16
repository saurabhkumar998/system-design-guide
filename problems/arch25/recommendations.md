# Design a recommendation system

> Tier: Arch 25 · Difficulty: hard · Concepts: [vectors and ANN search](../../concepts/08-specialised/vectors-ann.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [caching](../../concepts/04-performance/caching.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [Kafka](../../concepts/05-async-events/kafka.md)

**In one line:** build the system behind YouTube's home page, Netflix rows or an e-commerce "you may also like": pick the 20 best items for each user out of hundreds of millions, in about 100 ms, and keep improving from what users do.

<!-- anim: rec-funnel -->

## 1. Clarify requirements

Ask which surface: home feed, "more like this" on an item page, or emails. Each changes latency and freshness needs. Here: a personalised home page.

**Functional**

- Return a ranked list of items for a user, with context (device, time, location).
- React to recent behaviour within minutes (watched a cricket video, see more cricket).
- Handle new users and new items (cold start).
- Respect business rules: no already-purchased items, diversity, policy filters.

**Non-functional**

- 300M daily users; 50k requests per second at peak; p99 under 150 ms server time.
- Catalogue of 100M items.
- Highly available: fall back to popular items rather than fail.
- Measurable: every change is A/B tested on engagement metrics.

**Out of scope:** the exact model architecture (describe the kinds of models and where they run), ads auctions.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Requests | 50k per second at peak | Each scores about 1,000 candidates |
| Scoring work | 50k × 1,000 | 50M model evaluations per second: needs a cheap first ranker |
| Item embeddings | 100M × 128 dims × 4 B | 51 GB, shard or compress for the ANN index |
| Events | 300M users × 200 events per day | 60B events per day, about 700k per second |
| Feature store reads | 50k × (1 user + 1,000 items) | 50M feature lookups per second, mostly cached |

## 3. API design

```text
GET /v1/recommendations?user_id=42&surface=home&limit=20&context=…
 -> {request_id, items: [{item_id, score, reason: "Because you watched X"}]}

POST /v1/events   [{request_id, item_id, type: impression | click | watch | purchase, value, ts}]
```

Every response carries a `request_id`; events reference it, so training data knows exactly what was shown and what the user did with it.

## 4. Data model

```mermaid
erDiagram
    ITEM {
        bigint item_id PK
        string category
        json metadata
        timestamp created_at
    }
    ITEM_EMBEDDING {
        bigint item_id PK
        string model_version PK
        bytes vector
    }
    USER_FEATURES {
        bigint user_id PK
        bytes user_embedding
        string recent_items
        json counters "clicks per category, last 7 days"
    }
    EVENT {
        string request_id
        bigint user_id
        bigint item_id
        string type
        float value
        timestamp ts
    }
    ITEM ||--o{ ITEM_EMBEDDING : has
```

- Events go to a log (Kafka) then a data lake for training.
- Features live in a feature store: an offline store (for training, with point-in-time correctness) and an online key-value store (for serving).
- Embeddings feed an approximate nearest-neighbour (ANN) index.

## 5. High-level design

```mermaid
flowchart TB
    U[Apps]:::client --> RS[Recommendation service]:::svc
    RS --> CG[Candidate generators<br/>ANN on embeddings, co-occurrence,<br/>trending, follow graph]:::svc
    CG --> ANN[(ANN index)]:::cache
    RS --> LR[Light ranker]:::svc
    RS --> HR[Heavy ranker<br/>GPU or CPU inference]:::svc
    LR --> FS[(Online feature store)]:::cache
    HR --> FS
    RS --> RR[Re-ranker<br/>diversity, filters, rules]:::svc
    RS -.fallback.-> POP[(Popular items cache)]:::cache
    U -.events.-> EV[[Event log]]:::queue
    EV --> SP[Stream jobs<br/>real-time features]:::svc --> FS
    EV --> DL[(Data lake)]:::db
    DL --> TR[Training pipelines]:::svc --> MR[(Model registry + embeddings)]:::db
    MR -.deploy.-> HR
    MR -.rebuild.-> ANN
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: rec-flow -->

### Serving path

```mermaid
sequenceDiagram
    participant U as App
    participant R as Rec service
    participant C as Candidate sources
    participant F as Feature store
    participant H as Ranking models
    U->>R: recommendations for user 42
    R->>F: user features and embedding
    par retrieval
        R->>C: ANN neighbours of user embedding
        R->>C: co-watched with recent items
        R->>C: trending in region
    end
    C-->>R: about 1000 candidates
    R->>F: item features in batch
    R->>H: light rank to 200, heavy rank to 50
    H-->>R: scores
    R->>R: diversity and business rules
    R-->>U: 20 items and request id
```

1. Retrieval: several cheap sources produce about a thousand candidates (embedding neighbours, co-occurrence, trending, new items for exploration).
2. Light ranking: a small model trims to a few hundred.
3. Heavy ranking: a large model predicts multiple outcomes (click, watch time, like) using rich features; scores are combined.
4. Re-ranking: diversity, freshness, filtering seen or blocked items, business rules; return with a request id.
5. Failure path: each stage has a deadline; if a stage times out, use what earlier stages produced, or fall back to cached popular items for the region.

## 6. Deep dives

### Deep dive 1: candidate generation

<!-- anim: ann-ivf -->

- **Two-tower models:** one network embeds users, another embeds items, trained so that interactions have high dot products. Item vectors are precomputed and indexed; the user vector is computed per request; an ANN index (IVF, HNSW) returns neighbours in milliseconds.
- **Co-occurrence** ("people who watched X also watched Y"), computed in batch.
- **Fresh and trending** sources from streaming counts; **exploration** slots for new items.
- Many sources together give coverage; each is cheap.

### Deep dive 2: features, training and feedback

<!-- anim: stream-windows -->

- Real-time features (last 10 items, clicks in the last hour) come from stream jobs into the online feature store; slow features (long-term tastes) from daily batch jobs.
- **Training-serving skew** is the classic bug: log the features used at serving time, or make the offline store reproduce them as of the event time.
- Labels come from events joined to impressions by request id; negative examples are shown-but-not-clicked items.
- Retrain daily or continuously; refresh embeddings and the ANN index; ship models behind A/B tests.

### Deep dive 3: cold start, feedback loops and evaluation

- New users: popular in region, onboarding choices, context (device, time), then fast-adapting session features.
- New items: content-based embeddings from metadata, text or images, plus exploration traffic to gather signals.
- Feedback loops: the model only learns from what it showed. Exploration and diversity keep it from narrowing.
- Evaluation: offline metrics (recall at k, NDCG) to filter ideas; online A/B tests decide, on long-term metrics like retention, not just clicks.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[App]:::client --> B1[Nightly batch: top-N per user in a table]:::db
    end
    subgraph X100[100x]
      U2[App]:::client --> R2[Online funnel: retrieval, light, heavy, re-rank]:::svc
      R2 --> F2[(Online features + ANN)]:::cache
      E2[[Events]]:::queue --> S2[Streaming features + continuous training]:::svc --> F2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Scoring cost | Too many candidates for the heavy model | Multi-stage funnel, light ranker |
| Feature lookups | Millions per second | Batch reads, caching item features, co-located stores |
| ANN index size | Hundreds of millions of items | Sharding, quantisation (PQ), filtering partitions |
| Staleness | Batch-only pipelines | Streaming features, frequent retraining |
| Precomputed lists | Users with changing context | Online scoring with precomputation only as fallback |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Multi-stage funnel | One model over all items | Cost and latency |
| Online ranking | Precompute per user nightly | Reacts to context and recent actions |
| ANN retrieval | Exact nearest neighbours | Milliseconds instead of seconds, small recall loss |
| Exploration slots | Pure exploitation | Avoids feedback loops, helps new items |
| Fallback to popular | Return errors | A decent page beats an empty one |

## 9. Senior signals

- Structures the problem as retrieval, ranking, re-ranking with numbers per stage.
- Separates offline training from online serving and names training-serving skew.
- Uses request ids to join impressions and outcomes.
- Covers cold start, exploration and feedback loops.
- Defines success through A/B tests and has graceful fallbacks.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify surface, scale, latency, objectives |
| 5 to 10 | Estimate requests, scoring work, events, embeddings |
| 10 to 15 | APIs and data: events, features, embeddings |
| 15 to 25 | Serving funnel: retrieval, ranking, re-ranking |
| 25 to 33 | Data and training loop, feature store |
| 33 to 40 | Cold start, freshness, feedback loops |
| 40 to 45 | Evaluation, fallbacks, trade-offs |

**Common mistakes:** running one heavy model over the whole catalogue; no event logging design; ignoring cold start; measuring only offline accuracy.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Recommend items | Plus latency | Plus freshness, cold start, objectives |
| Estimation | None | Requests | Scoring work, events, embedding size |
| Serving architecture | One model | Retrieval and ranking | Full funnel with budgets and fallbacks |
| Retrieval | Ignored | Popular items | Two-tower embeddings, ANN, multiple sources |
| Data and training | Ignored | Batch training | Events with request ids, feature store, skew |
| Freshness and cold start | Ignored | One of them | Streaming features, exploration, content embeddings |
| Evaluation | Ignored | Offline metrics | A/B testing on long-term metrics |

## 12. Concepts used

- [Vectors and ANN search](../../concepts/08-specialised/vectors-ann.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Caching](../../concepts/04-performance/caching.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Kafka](../../concepts/05-async-events/kafka.md)

## References

- Covington, Adams, Sargin, "Deep Neural Networks for YouTube Recommendations", RecSys 2016. https://research.google/pubs/deep-neural-networks-for-youtube-recommendations/
- Yi et al., "Sampling-Bias-Corrected Neural Modeling for Large Corpus Item Recommendations" (two-tower retrieval), RecSys 2019. https://research.google/pubs/sampling-bias-corrected-neural-modeling-for-large-corpus-item-recommendations/
- Netflix Technology Blog, "System Architectures for Personalization and Recommendation", 2013. https://netflixtechblog.com/system-architectures-for-personalization-and-recommendation-e081aa94b5d8
- Malkov and Yashunin, "Efficient and robust approximate nearest neighbor search using HNSW graphs", 2016. https://arxiv.org/abs/1603.09320
