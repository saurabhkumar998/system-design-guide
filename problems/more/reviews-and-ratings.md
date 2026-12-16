# Design reviews and ratings

> Tier: More problems · Difficulty: medium · Concepts: [caching](../../concepts/04-performance/caching.md), [message queues](../../concepts/05-async-events/message-queues.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [sharding](../../concepts/03-distributing-data/sharding.md)

**In one line:** let customers rate and review products, show trustworthy averages and the most helpful reviews on busy product pages, and keep fake and abusive reviews out.

<!-- anim: rv-agg -->

## 1. Clarify requirements

**Functional**

- Submit a star rating with optional text and photos; one per user per product; edit or delete.
- Product page: average, count, star histogram, top reviews, filters (stars, verified, with photos), search within reviews.
- Helpful votes; seller responses; report abuse.
- Moderation before or shortly after publishing.

**Non-functional**

- 500M products, 2B reviews; 1M new reviews a day; product page views 100K per second.
- Summary data must load in under 50 ms on product pages.
- Trust: verified purchases, fraud detection, consistent policy enforcement.

**Out of scope:** seller ratings, Q&A on product pages.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Reviews | 2B × 1 KB | 2 TB of text plus photos in object storage |
| New reviews | 1M a day | About 12 per second |
| Product page views | 100K per second | Read the summary only, cached |
| Helpful votes | 20M a day | About 230 per second |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/products/{id}/reviews {rating, title, body, photo_ids}     -> {review_id, status: pending}
GET  /v1/products/{id}/rating-summary   -> {avg, count, histogram, bayesian_score}
GET  /v1/products/{id}/reviews?sort=helpful|recent&stars=&verified=&q=&cursor=
POST /v1/reviews/{id}/helpful           (idempotent per user)
POST /v1/reviews/{id}/report {reason}
```

## 4. Data model

```mermaid
erDiagram
    REVIEW {
        bigint review_id PK
        bigint product_id "shard key"
        bigint user_id
        int rating
        text body
        bool verified
        string status "pending, published, rejected"
        int helpful_count
        timestamp created_at
    }
    SUMMARY {
        bigint product_id PK
        int count
        string histogram "count per star"
        float average
    }
    HELPFUL_VOTE {
        bigint review_id PK
        bigint user_id PK
    }
    REVIEW ||--o{ HELPFUL_VOTE : receives
```

## 5. High-level design

```mermaid
flowchart TB
    U[Shoppers]:::client --> API[Review service]:::svc
    API --> RDB[(Reviews DB<br/>sharded by product)]:::db
    API --> EV[[Review events]]:::queue
    EV --> MOD[Moderation and fraud]:::svc --> RDB
    EV --> AGG[Summary aggregator]:::svc --> SUM[(Summaries cache)]:::cache
    EV --> SI[Review search indexer]:::svc --> SX[(Search index)]:::db
    PP[Product page]:::client --> SUM
    PP --> API
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: rv-flow -->

### Product page read

```mermaid
sequenceDiagram
    participant P as Product page
    participant S as Summary cache
    participant R as Review service
    P->>S: summary for product 77
    S-->>P: 4.6 from 2,013, histogram
    P->>R: top 5 reviews by helpfulness
    R-->>P: reviews from cached first page
```

1. Reviews are stored sharded by product so a product's reviews are together.
2. Submission checks purchase and limits, stores the review as pending, and emits an event.
3. Moderation (models plus people) publishes or rejects; fraud signals hold suspicious bursts.
4. An aggregator maintains each product's count and histogram incrementally; the product page reads only this summary and a cached first page of reviews.
5. Helpful votes are idempotent rows with async counters; sorting by helpfulness uses a confidence-adjusted score.
6. Failure path: if aggregation lags, summaries are slightly stale; a nightly job recomputes from source.

## 6. Deep dives

### Deep dive 1: aggregates

- Keep count and histogram (five counters) per product; the average and Bayesian score derive from them.
- Edits and deletes adjust the histogram (remove old rating, add new).
- Recompute nightly to correct drift.

### Deep dive 2: fake reviews

- Signals: verified purchase, account age, review velocity per product, similar text across accounts, incentive language, device and network links.
- Hold suspicious reviews and exclude them from aggregates while investigated.
- Policies need appeal paths; sellers cannot remove negative reviews.

<!-- anim: fr-threshold -->

### Deep dive 3: showing the best reviews

- Rank by helpfulness with confidence (not raw votes), recency, verified status and diversity of star ratings (show some critical reviews).
- Review search: full-text index within a product, plus extracted topics ("battery life").

<!-- anim: qa-rank -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      P1[Page]:::client --> D1[(AVG over reviews per view)]:::db
    end
    subgraph X100[100x]
      P2[Pages]:::client --> S2[(Summary cache)]:::cache
      W2[Writes]:::client --> R2[(Reviews by product)]:::db --> E2[[Events]]:::queue --> A2[Aggregator]:::svc --> S2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Averages per view | Heavy traffic | Precomputed summaries |
| Popular products | 100K reviews | Paginate, cache first page |
| Fraud bursts | Launches | Velocity checks, holds |
| Search in reviews | Free text | Search index per product |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Async aggregates | Compute on read | Fast pages |
| Bayesian score for ranking | Plain average | Avoid tiny samples dominating |
| Moderate then publish | Publish then moderate | Trust, small delay |

## 9. Senior signals

- Precomputes summaries from a histogram.
- Uses Bayesian averages and confidence-based helpfulness.
- Designs fraud detection and holds.
- Shards by product and caches the first page.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Write and read paths |
| 25 to 35 | Aggregates and ranking |
| 35 to 45 | Fraud, scaling, trade-offs |

**Common mistakes:** computing averages on every view; trusting raw averages for ranking; no fraud handling.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Stars | Plus text | Plus helpful, moderation, search |
| Aggregates | Query | Cached average | Histogram, incremental, reconciled |
| Ranking | Average | Count weighted | Bayesian, confidence helpfulness |
| Trust | Ignored | Verified badge | Fraud signals, holds, policy |
| Storage | One table | Indexed | Sharded by product |
| Reads | DB | Cache | Summary + first page cache |
| Scale | Ignored | Replicas | Event-driven aggregation |

## 12. Concepts used

- [Caching](../../concepts/04-performance/caching.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)

## References

- Evan Miller, "Bayesian Average Ratings". https://www.evanmiller.org/bayesian-average-ratings.html
