# Design an ad click prediction system

> Tier: Arch 75 · Difficulty: hard · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [Kafka](../../concepts/05-async-events/kafka.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [caching](../../concepts/04-performance/caching.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** an ML system that predicts the probability a user clicks an ad, fast enough to score hundreds of candidates per request, accurate and calibrated enough that ad ranking and billing can trust it, and retrained continuously from billions of fresh impressions.

<!-- anim: acp-calib -->

## 1. Clarify requirements

**Functional**

- Given a request (user, page or app, time, device) and a set of candidate ads, return a predicted click-through rate (pCTR) for each.
- Ranking uses bid × pCTR (expected value), so predictions must be calibrated, not just correctly ordered.
- Log impressions and clicks; build training data with correct labels; retrain and roll out new models safely.
- Monitor model quality online: calibration, log loss, CTR, revenue.

**Non-functional**

- 500K ad requests per second, 300 candidates each, so 150M predictions per second.
- Scoring budget about 10 ms per request at p99.
- Freshness: new ads and trends must be learned within hours, not weeks.
- Training on billions of examples a day.

**Out of scope:** candidate retrieval and the auction itself (mention), creative generation.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Predictions | 500K requests × 300 candidates | 150M per second, so the model must be cheap per candidate |
| Impressions logged | 500K × 3 ads shown | 1.5M per second, about 130B a day |
| Clicks | 1% of impressions | About 15K per second |
| Training rows | Keep all clicks, 10% of non-clicks | About 14B a day |
| Feature lookups | User features once, ad features per candidate | Ad features cached in memory on scorers |

<!-- anim: est-funnel -->

## 3. API design

```text
Internal scoring (gRPC):
Score(request_context, user_id, candidates: [ad_id], model="ctr")
   -> [{ad_id, pctr, model_version}]
Logging:
impression {impression_id, request_id, ad_id, features_snapshot_ref, pctr, model_version, ts}
click      {impression_id, ts}
Model lifecycle:
POST /models/ctr/versions {artifact, training_window, offline_metrics}
POST /models/ctr/rollout  {version, traffic_pct}
```

## 4. Data model

```mermaid
erDiagram
    IMPRESSION {
        string impression_id PK
        string request_id
        string user_id
        string ad_id
        float pctr
        string model_version
        timestamp ts
    }
    CLICK {
        string impression_id FK
        timestamp ts
    }
    TRAINING_EXAMPLE {
        string impression_id PK
        blob features "as logged at serving"
        int label "1 click, 0 no click"
        float sample_weight
    }
    MODEL_VERSION {
        string version PK
        string training_window
        float offline_logloss
        string status "candidate, canary, live"
    }
    IMPRESSION ||--o| CLICK : "may get"
    IMPRESSION ||--|| TRAINING_EXAMPLE : "becomes"
```

## 5. High-level design

```mermaid
flowchart TB
    ADS[Ad server<br/>candidates from retrieval]:::client --> SC[Scoring service<br/>model in memory]:::svc
    SC --> FS[(Online feature store)]:::cache
    ADS --> IMP[[Impression log]]:::queue
    TRK[Click tracker]:::edge --> CL[[Click log]]:::queue
    IMP --> J[Stream joiner<br/>30 min window]:::svc
    CL --> J
    J --> TD[(Training data lake)]:::db
    TD --> TR[Training<br/>incremental and full]:::svc
    TR --> REG[(Model registry)]:::db
    REG --> SC
    J --> MON[Online monitoring<br/>calibration, CTR]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: acp-flow -->

### Scoring one request

```mermaid
sequenceDiagram
    participant A as Ad server
    participant S as Scoring service
    participant F as Feature store
    A->>S: score user 81 with 300 candidates
    S->>F: user features (one call)
    S->>S: ad features from local cache
    S->>S: batch forward pass, 300 rows
    S->>S: apply sampling and calibration correction
    S-->>A: pCTR per ad, model v42
    A-)A: log impression with features and version
```

1. Retrieval upstream narrows millions of ads to a few hundred candidates; this system only scores them.
2. The scoring service fetches user features once, reads ad features from an in-memory cache, and runs one batched model call.
3. Outputs are corrected for training-time negative sampling and passed through a calibration layer, because the auction multiplies pCTR by money.
4. The ad server logs each impression with the exact features and model version used.
5. A stream job joins impressions with clicks inside an attribution window and writes labelled examples; training reads them continuously.
6. Failure path: if the feature store is slow, score with defaults for missing features; if the model server is down, fall back to a simpler model or historical CTR per ad rather than showing nothing.

## 6. Deep dives

### Deep dive 1: features and the model

- Feature types: user (past clicks by category, recency), ad (historical CTR, advertiser), context (page topic, time, device, position), and crosses (user category × ad category).
- Very high-cardinality ids (user, ad, site) are handled by feature hashing into a fixed-size space or by learned embeddings.
- Models: logistic regression with online learning (fast, well calibrated, easy to update), gradient-boosted trees for feature transforms, or deep models that learn feature interactions. Many systems combine them.
- Position bias: ads shown higher get clicked more regardless of quality. Include position as a training feature and set it to a fixed value at serving time.

<!-- anim: stream-windows -->

### Deep dive 2: training data and freshness

- Labels are late: a click can come minutes after the impression. A fixed join window trades label accuracy against freshness; late clicks can be added as corrections.
- Log features at serving time instead of re-computing them later; this removes training-serving skew.
- Negative downsampling cuts training cost by about 10x; the sample weight or the correction formula (shown above) restores calibration.
- Continuous training: warm-start from the current model and train on the newest hour; do a full retrain periodically to avoid drift.

### Deep dive 3: evaluation and safe rollout

- Offline: log loss (rewards calibration) and AUC (ranking only). A new model must beat the current one on the most recent held-out day.
- Online: A/B test on a small share of traffic, watching CTR, revenue, advertiser cost per click and calibration (predicted clicks divided by actual clicks should be close to 1).
- Guardrails: auto-rollback if calibration drifts beyond a threshold; alert on feature distribution shifts.
- Feedback loops: the model decides what is shown, which decides the training data; reserve a little exploration traffic to keep learning about new ads.

<!-- anim: ab-calc -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Ad server]:::client --> M1[Model in ad server process]:::svc
      M1 --> L1[(Daily batch training)]:::db
    end
    subgraph X100[100x]
      A2[Ad servers]:::client --> S2[Scoring fleet with GPU or optimised CPU]:::svc
      S2 --> F2[(Online feature store)]:::cache
      A2 --> K2[[Impression and click streams]]:::queue --> J2[Stream joiner]:::svc
      J2 --> T2[Continuous training]:::svc --> R2[(Model registry)]:::db --> S2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Scoring compute | 150M predictions per second | Batching, model distillation, cheap first-stage model |
| Feature lookups | Per candidate | Ad features cached on scorers, user features once |
| Training data volume | 130B impressions a day | Negative downsampling with correction |
| Model staleness | New ads, trends | Continuous training, hourly pushes |
| Silent quality drops | Data bugs | Calibration and feature drift monitors, auto-rollback |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Log features at serving | Recompute for training | Removes training-serving skew, costs storage |
| Downsample negatives | Train on everything | 10x cheaper, needs correction |
| Fixed click window | Wait for all clicks | Fresher data, a few late labels missed |
| Log loss as main metric | AUC only | The auction needs calibrated probabilities |
| Simple fallback model | Fail the request | Revenue continues during incidents |

## 9. Senior signals

- Explains why calibration matters, not just ranking.
- Logs features at serving time and discusses training-serving skew.
- Handles delayed labels with a join window.
- Knows negative downsampling and its correction.
- Mentions position bias and exploration.
- Defines offline and online metrics and safe rollout with guardrails.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify where prediction sits, scale, latency |
| 5 to 10 | Estimate predictions, impressions, training rows |
| 10 to 15 | APIs and data model |
| 15 to 25 | Serving path and features |
| 25 to 33 | Training data, labels, freshness |
| 33 to 40 | Evaluation, A/B, monitoring |
| 40 to 45 | Scaling and trade-offs |

**Common mistakes:** only talking about model architecture; ignoring label delay; recomputing features for training; forgetting calibration; no fallback when scoring fails.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Predict clicks | Plus latency | Plus calibration, freshness, monitoring |
| Serving | Model call per ad | Batched | Batched, cached features, fallback |
| Features | Vague | Listed | Hashing or embeddings, crosses, position bias |
| Labels | Ignored | Join clicks | Window, late clicks, downsampling correction |
| Training | Offline once | Daily | Continuous with periodic full retrain |
| Evaluation | Accuracy | AUC | Log loss, calibration, A/B with guardrails |
| Scaling | Ignored | More servers | Distillation, caching, stream pipeline |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- McMahan et al., "Ad Click Prediction: a View from the Trenches" (Google). https://research.google/pubs/ad-click-prediction-a-view-from-the-trenches/
- He et al., "Practical Lessons from Predicting Clicks on Ads at Facebook" (ADKDD 2014). https://dl.acm.org/doi/10.1145/2648584.2648589
