# Design a fraud detection system

> Tier: Arch 50 · Difficulty: hard · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [Kafka](../../concepts/05-async-events/kafka.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [circuit breaker](../../concepts/06-transactions-resilience/circuit-breaker.md)

**In one line:** decide in under 100 milliseconds whether a payment, sign-up or login is fraudulent, by combining real-time behaviour signals, rules and machine learning, and keep learning as fraudsters change tactics.

<!-- anim: fr-threshold -->

## 1. Clarify requirements

**Functional**

- Score events in real time: payments, account sign-ups, logins, payout changes.
- Decisions: allow, challenge (OTP, 3-D Secure, ID check), hold for manual review, block.
- Rules that analysts can write and change without a deploy (blocklists, velocity limits).
- Case management for manual review, with explanations (reason codes).
- Feedback: chargebacks, confirmed fraud and review outcomes become labels.

**Non-functional**

- Latency: p99 under 100 ms inside the checkout path.
- Throughput: 20K payments per second at peak.
- Availability: the checkout must not fail because fraud scoring is down (fail to a safe default policy).
- Feature freshness: velocity counters current within a second or two.
- Explainability and audit for regulators and disputes.

**Out of scope:** anti-money-laundering investigations (slower, batch), payment processing itself (see [payment gateway](../arch25/payment-gateway.md)).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Payments | 300M a day, peak 20K per second | 20K scoring calls per second |
| Features per call | 200 to 500, from 6 entities (user, card, device, IP, merchant, address) | About 6 key-value lookups per call, batched |
| Feature store reads | 20K × 6 | 120K reads per second, sub-millisecond each |
| Velocity counters | Updated by every event, windows of 1 min to 30 days | Millions of counter updates per second |
| Labels | Fraud rate 0.1 to 0.5%; chargebacks arrive 30 to 90 days later | Very imbalanced, delayed labels |
| Latency budget | 100 ms total | About 10 ms features, 10 ms model, rest network and rules |

<!-- anim: latency-ladder -->

## 3. API design

```text
POST /risk/evaluate
     {event_type: payment, event_id, user_id, card_fingerprint, device_id, ip, amount, currency, merchant_id, ...}
     -> {decision: allow | challenge | review | block, score: 0.67, reasons: ["new_device", "velocity_card_1h"], model_version}
POST /risk/feedback   {event_id, label: fraud | legit, source: chargeback | review | customer_report}
Analyst tools:
POST /rules           {name, condition: "card.payments_1h > 5 and amount > 10000", action: challenge, mode: shadow}
GET  /cases?queue=high_value
```

## 4. Data model

```mermaid
erDiagram
    RISK_EVENT {
        string event_id PK
        string event_type
        string entities "user, card, device, ip"
        timestamp at
    }
    DECISION {
        string event_id PK
        string decision
        float score
        string reasons
        string model_version
        string rules_fired
        string feature_snapshot "for audit and training"
    }
    ONLINE_FEATURES {
        string entity_key PK "card:ab12"
        string counters "payments_1h, amount_24h, distinct_devices_7d"
        timestamp updated_at
    }
    RULE {
        string rule_id PK
        string condition
        string action
        string mode "active, shadow"
    }
    LABEL {
        string event_id PK
        string label
        string source
        timestamp received_at
    }
    RISK_EVENT ||--|| DECISION : gets
    RISK_EVENT ||--o| LABEL : "labelled later"
```

The decision row keeps a snapshot of the features used, so training uses exactly what the model saw at decision time.

## 5. High-level design

```mermaid
flowchart TB
    CO[Checkout, sign-up, login]:::client --> RS[Risk service<br/>timeout 100 ms]:::svc
    RS --> FS[(Online feature store<br/>Redis or Aerospike)]:::cache
    RS --> RE[Rules engine<br/>analyst rules, blocklists]:::svc
    RS --> MS[Model server<br/>gradient boosting, graph features]:::svc
    RS --> DL[[Decision log]]:::queue
    CO --> EVS[[Event stream]]:::queue
    EVS --> SP[Stream processor<br/>velocity counters]:::svc
    SP --> FS
    DL --> OFF[(Offline store<br/>features + decisions)]:::db
    LB[Chargebacks, reviews]:::edge --> OFF
    OFF --> TR[Training and evaluation]:::svc
    TR --> MS
    RS --> CM[Case management<br/>manual review]:::client
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: fr-flow -->

### Scoring a payment

```mermaid
sequenceDiagram
    participant C as Checkout
    participant R as Risk service
    participant F as Feature store
    participant M as Model server
    participant E as Rules engine
    C->>R: evaluate payment
    R->>F: batch get user, card, device, IP features
    F-->>R: 240 features
    par model and rules
        R->>M: score
        M-->>R: 0.67
    and
        R->>E: evaluate rules
        E-->>R: velocity rule fired
    end
    R-->>C: challenge, reasons
    R-)R: log decision and feature snapshot
```

1. The checkout calls the risk service with the event and its entities.
2. The risk service batch-reads pre-computed features for every entity from the online store.
3. The model and the rules run in parallel; a policy layer combines the model score, rule outcomes and business context (amount, merchant risk) into a decision.
4. The decision and a feature snapshot are logged asynchronously.
5. Failure path: on timeout or error, the checkout uses a fallback policy (allow small amounts from known customers, challenge others) behind a circuit breaker, so fraud scoring outages never stop payments entirely.

## 6. Deep dives

### Deep dive 1: real-time features

<!-- anim: stream-windows -->

- Most predictive signals are velocities and relationships: payments per card in the last hour, distinct cards per device in a day, amount compared with the user's usual, distance from the last login location.
- A stream processor keeps windowed aggregates per entity and writes them to the online store. Long windows (30 days) are computed in batch and combined with short streaming windows.
- Online/offline consistency: the same feature definitions produce both the online values and the training data (a feature store). Training must use values *as of* decision time (point-in-time joins), or the model learns from the future and disappoints in production.

### Deep dive 2: rules, models and the decision policy

- **Rules** react within minutes to a new attack and encode hard requirements (sanctions, blocklists). Every rule is tested in shadow mode first, measuring what it would have caught and how many good customers it would have hit.
- **Models** (gradient-boosted trees are the workhorse; graph features catch rings of linked accounts) generalise across patterns. Class imbalance needs careful sampling and metrics such as precision at a fixed recall, not accuracy.
- **Policy:** thresholds are chosen by cost: fraud loss and fees versus lost sales from false declines and friction. Challenges are a middle band that lets good customers through.

### Deep dive 3: delayed labels and adversaries

- Chargebacks arrive weeks later, so the most recent data has no labels yet. Use faster proxy labels (manual review outcomes, customer reports) and correct when chargebacks arrive.
- Blocked transactions never get labels (you never learn if they were fraud). Keep a tiny random holdout that is allowed or challenged instead of blocked to measure the truth.
- Fraudsters probe and adapt. Monitor score distributions and rule hit rates for drift, retrain often, and roll out new models in shadow mode, then on a small share of traffic.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Checkout]:::client --> R1[Rules in app code]:::svc --> D1[(SQL queries for counts)]:::db
    end
    subgraph X100[100x]
      C2[Checkout]:::client --> R2[Risk service pool]:::svc
      R2 --> F2[(Sharded online feature store)]:::cache
      R2 --> M2[Model servers, CPU]:::svc
      S2[Stream processors]:::svc --> F2
      R2 --> L2[[Decision log]]:::queue --> O2[(Offline store)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Count queries on the payments DB | Any real volume | Pre-computed streaming counters |
| Feature lookup latency | Hundreds of features | Store per entity, one batched read per entity |
| Hot entities | A big merchant or shared IP | Split counters, cap per-entity work |
| Model latency | Large models | Trees on CPU, deep models only on the risky slice |
| Rule sprawl | Hundreds of rules | Shadow testing, ownership, expiry, hit-rate monitoring |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Synchronous scoring in checkout | Score after payment | Stop fraud before money moves |
| Fail to fallback policy | Fail closed (block all) | Outages must not stop all payments |
| Rules + model | Only one | Rules react fast; models generalise |
| Challenge band | Allow or block only | Fewer false declines |
| Feature snapshot logged | Recompute features for training | Exactly what the model saw; no leakage |

## 9. Senior signals

- Works within an explicit latency budget.
- Explains velocity features and how they are kept fresh.
- Raises online/offline consistency and point-in-time correctness.
- Sets thresholds by cost, with a challenge band.
- Handles delayed labels and the missing labels of blocked events.
- Has a safe fallback when scoring fails.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify events, decisions, latency, fraud types |
| 5 to 10 | Estimate rates, features, latency budget |
| 10 to 18 | Architecture: risk service, feature store, rules, model |
| 18 to 26 | Real-time features and streaming counters |
| 26 to 33 | Decision policy, thresholds, challenges |
| 33 to 40 | Labels, training, shadow mode, drift |
| 40 to 45 | Failures and trade-offs |

**Common mistakes:** querying the main database for counts at decision time; a model with no rules or no fallback; training on features computed later than the decision; measuring accuracy on a 0.2% fraud rate.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Detect fraud | Plus latency | Plus decisions, explainability, fallback |
| Estimation | None | Requests per second | Plus features and latency budget |
| Features | Static data | Some velocities | Streaming windows per entity, feature store |
| Decisioning | One model | Model + rules | Cost-based policy with challenge band |
| Learning loop | None | Retraining | Delayed labels, point-in-time joins, shadow rollout |
| Resilience | Ignored | Timeout | Fallback policy, circuit breaker |
| Operations | None | Monitoring | Drift, rule hit rates, holdouts |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Circuit breaker](../../concepts/06-transactions-resilience/circuit-breaker.md)

## References

- Stripe, "A primer on machine learning for fraud detection". https://stripe.com/guides/primer-on-machine-learning-for-fraud-protection
- Uber Engineering, "Michelangelo: Uber's machine learning platform" (feature store, online/offline). https://www.uber.com/blog/michelangelo-machine-learning-platform/
- Feast documentation, "Point-in-time joins". https://docs.feast.dev/getting-started/concepts/point-in-time-joins
