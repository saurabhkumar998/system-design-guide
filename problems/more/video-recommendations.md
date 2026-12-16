# Design video recommendations

> Tier: More problems · Difficulty: hard · Concepts: [vectors and ANN search](../../concepts/08-specialised/vectors-ann.md), [caching](../../concepts/04-performance/caching.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** pick the 20 videos each viewer is most likely to enjoy from a catalogue of billions, in about 150 ms, learning from every impression and watch, while keeping room for new creators and avoiding narrow or harmful feeds.

<!-- anim: vr-explore -->

## 1. Clarify requirements

**Functional**

- Surfaces: home feed, "up next" after a video, and subscriptions feed.
- Signals: watches (and how long), likes, skips, "not interested", searches, subscriptions.
- New uploads become recommendable within minutes; new users get sensible feeds right away.
- Policy: no unsafe content, limits per creator and topic.

**Non-functional**

- 500M daily users, 50K feed requests per second at peak; p99 under 200 ms.
- Catalogue: billions of videos, hundreds of thousands uploaded per day.
- Online metrics measured by A/B tests; long-term satisfaction is the goal, not clicks.

**Out of scope:** video transcoding and delivery (see video streaming designs), ads ranking.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Feed requests | 50K per second | Stateless serving tier |
| Candidates per request | About 2,000 | Ranker scores 100M items per second in total |
| Video embeddings | 1B × 128 floats × 4 bytes | 512 GB, compressed for an ANN index |
| Interaction logs | 500M users × 100 events per day | 50B events per day for training |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/feed/home?cursor=...&context=...          -> [{video_id, reason, tracking_id}]
GET  /v1/feed/next?video_id=...                    -> up-next list
POST /v1/events  [{tracking_id, type: "impression" | "click" | "watch" | "skip" | "not_interested", seconds}]
```

## 4. Data model

```mermaid
erDiagram
    VIDEO_FEATURES {
        string video_id PK
        string embedding
        int age_hours
        float ctr_7d
        float avg_watch_fraction
        string topics
    }
    USER_FEATURES {
        string user_id PK
        string embedding
        string recent_watches
        string topic_affinities
    }
    IMPRESSION_LOG {
        string tracking_id PK
        string user_id
        string video_id
        string model_version
        int position
        int watch_seconds
    }
    VIDEO_FEATURES ||--o{ IMPRESSION_LOG : shown
    USER_FEATURES ||--o{ IMPRESSION_LOG : sees
```

## 5. High-level design

```mermaid
flowchart TB
    U[Apps]:::client --> RS[Recommendation service]:::svc
    RS --> CG1[(ANN index: user to video embeddings)]:::cache
    RS --> CG2[Subscriptions and fresh uploads]:::svc
    RS --> CG3[Trending and exploration pools]:::cache
    RS --> FS[(Feature store: online)]:::cache
    RS --> RK[Ranking model servers]:::svc
    RS --> PO[Policy and diversity rules]:::svc
    U --> EV[[Interaction events]]:::queue
    EV --> RT[Real-time feature updates]:::svc --> FS
    EV --> LK[(Logs in data lake)]:::db --> TR[Training pipelines]:::svc --> RK
    TR --> CG1
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: vr-flow -->

### A feed request

```mermaid
sequenceDiagram
    participant A as App
    participant R as Rec service
    participant C as Candidate sources
    participant F as Feature store
    participant M as Ranker
    A->>R: home feed
    R->>C: candidates from several sources
    C-->>R: about 2000 videos
    R->>F: features for user and candidates
    R->>M: score candidates
    M-->>R: predicted click, watch, satisfaction
    R->>R: diversity, policy, exploration slots
    R-->>A: 20 videos with tracking ids
```

1. Candidate generation runs several cheap sources in parallel: embedding nearest neighbours, subscriptions, fresh uploads, trending, exploration.
2. The feature store returns precomputed and real-time features for the user and candidates.
3. A ranking model predicts several outcomes; a value function combines them (for example watch time weighted by satisfaction, minus predicted "not interested").
4. Rules enforce diversity, policy and exploration; results carry tracking ids.
5. Interactions stream back: some features update in seconds (what you just watched), models retrain daily or continuously.
6. Failure path: if the ranker times out, return candidates ordered by a simple score; if candidate sources fail, fall back to cached popular videos for the region.

## 6. Deep dives

### Deep dive 1: candidate generation

- Two-tower models embed users and videos into the same space; approximate nearest neighbour search finds candidates in milliseconds.
- Several sources protect against one source's blind spots.
- New videos: content-based embeddings until enough interactions exist.

<!-- anim: ann-ivf -->

### Deep dive 2: ranking and objectives

- Multi-task models predict click, watch fraction, like, skip; the combination is a product decision tested with A/B experiments.
- Position bias: items at the top get clicked more; log position and correct for it in training.

<!-- anim: rec-funnel -->

### Deep dive 3: feedback loops

- The model only learns about what it shows; exploration slots and fresh-video boosts keep learning broad.
- Guardrails: caps per creator and topic, policy filters, user controls ("not interested").
- Measure long-term retention, not just today's clicks.

<!-- anim: ab-calc -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Popular videos per region]:::svc --> D1[(SQL)]:::db
    end
    subgraph X100[100x]
      R2[Rec service]:::svc --> C2[(ANN shards)]:::cache
      R2 --> F2[(Online feature store)]:::cache
      R2 --> M2[GPU or CPU ranking servers]:::svc
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Ranking cost | Scoring thousands per request | Funnel: cheap sources, light ranker, heavy ranker on fewer |
| Feature fetch latency | Many features | Batch reads, co-located caches |
| Stale feeds | Fresh uploads | Real-time features, fresh source |
| Training data volume | Billions of events | Sampling negatives, incremental training |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Multi-source candidates | One giant model over everything | Latency and coverage |
| Satisfaction-weighted objective | Clicks | Long-term value, less clickbait |
| Exploration slots | Pure exploitation | Learning and creator fairness |

## 9. Senior signals

- Describes the retrieval and ranking funnel with sizes.
- Chooses objectives beyond clicks and tests them.
- Handles cold start for videos and users.
- Plans for feedback loops, position bias and fallbacks.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify surfaces, signals, goal |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Candidate generation |
| 25 to 35 | Features, ranking, objectives |
| 35 to 45 | Feedback, exploration, scaling, trade-offs |

**Common mistakes:** ranking the whole catalogue per request; optimising clicks only; no cold start plan; no logging for training.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Recommend videos | Plus surfaces | Plus objective, freshness, policy |
| Retrieval | Popular list | One source | Multiple sources with ANN |
| Ranking | Sort by views | Model | Multi-task with value function |
| Features | None | Batch | Batch plus real-time feature store |
| Feedback | None | Logs | Logs with position, model version, training loop |
| Exploration | None | Random | Explore slots, fresh boosts, guardrails |
| Scale | Ignored | Cache | Funnel sizes, fallbacks, latency budget |

## 12. Concepts used

- [Vectors and ANN search](../../concepts/08-specialised/vectors-ann.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Covington, Adams, Sargin, "Deep Neural Networks for YouTube Recommendations", RecSys 2016. https://research.google/pubs/deep-neural-networks-for-youtube-recommendations/
