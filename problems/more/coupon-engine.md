# Design a coupon and promotions engine

> Tier: More problems · Difficulty: medium · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [idempotency](../../concepts/05-async-events/idempotency.md), [distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md), [caching](../../concepts/04-performance/caching.md), [API design](../../concepts/01-foundations/api-design.md)

**In one line:** let marketing create discounts and coupon codes with rules (who, what, when, how much, how many), evaluate them on every cart in milliseconds, and redeem limited coupons exactly within their limits even during flash sales.

<!-- anim: cp-rules -->

## 1. Clarify requirements

**Functional**

- Promotion types: percentage or fixed off, buy X get Y, free shipping, tiered spend, bundle price.
- Conditions: dates, user segments (first order, members), categories or SKUs, minimum spend, channels.
- Codes: public codes, unique single-use codes (millions), automatic promotions with no code.
- Limits: total uses, per-user uses, budget caps.
- Stacking and priority rules; show the best deal automatically.

**Non-functional**

- Cart evaluations 50K per second at sale peaks; under 30 ms each.
- Limits never exceeded (or exceeded by a tiny, known amount).
- Redemptions consistent with orders: refunds and cancellations release uses.
- Auditability: why did this order get this discount?

**Out of scope:** pricing engine for base prices, marketing campaign tools.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Active promotions | 10K rules | Fit in memory in every evaluator |
| Unique codes | 100M single-use codes | Key-value store by code |
| Evaluations | 50K per second | In-memory rule matching, stateless evaluators |
| Redemptions | 2K per second at peak | Atomic counters per limited promotion |

<!-- anim: est-calc -->

## 3. API design

```text
Admin:
POST /v1/promotions  {name, type, conditions, benefit, limits: {total, per_user, budget}, stacking_group, priority, starts_at, ends_at}
POST /v1/promotions/{id}/codes  {count: 1000000, prefix}        -> async batch job
Runtime:
POST /v1/evaluate  {cart: {items, subtotal, user, channel}, codes: [...]}  -> {applied: [...], rejected: [{code, reason}], total_discount}
POST /v1/redemptions/reserve  {order_id, promotions, user}      -> reservation (expires 15 min)
POST /v1/redemptions/{id}/commit | /release
```

## 4. Data model

```mermaid
erDiagram
    PROMOTION {
        string promo_id PK
        string type
        string conditions "rule tree"
        string benefit
        string stacking_group
        int priority
        int total_limit
        int per_user_limit
        timestamp starts_at
        timestamp ends_at
    }
    CODE {
        string code PK
        string promo_id FK
        string state "unused, reserved, redeemed"
    }
    REDEMPTION {
        string redemption_id PK
        string promo_id FK
        string user_id
        string order_id
        string state "reserved, committed, released"
        int discount_minor
    }
    USAGE_COUNTER {
        string promo_id PK
        int used
        int reserved
    }
    PROMOTION ||--o{ CODE : issues
    PROMOTION ||--o{ REDEMPTION : records
```

## 5. High-level design

```mermaid
flowchart TB
    ADM[Marketing console]:::client --> PA[Promotion admin service]:::svc --> PDB[(Promotions DB)]:::db
    PDB --> PUB[[Rule change stream]]:::queue --> EVAL[Evaluators<br/>rules in memory]:::svc
    CART[Cart and checkout]:::client --> EVAL
    CART --> RED[Redemption service]:::svc
    RED --> CNT[(Atomic usage counters)]:::cache
    RED --> CODES[(Codes KV)]:::db
    RED --> RDB[(Redemptions DB)]:::db
    ORD[Order events: paid, cancelled, refunded]:::queue --> RED
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: cp-flow -->

### Evaluating a cart

```mermaid
sequenceDiagram
    participant C as Cart
    participant E as Evaluator
    C->>E: cart, user segment, codes
    E->>E: candidate promotions by SKU, category and code index
    E->>E: check conditions for each
    E->>E: resolve stacking by group and priority
    E->>E: compute discounts per line
    E-->>C: applied, rejected with reasons, totals
```

1. Promotions are authored in an admin tool, validated, versioned and published to evaluators as an in-memory rule set.
2. Cart evaluation indexes promotions by SKU, category and code to find candidates fast, checks conditions, resolves stacking and returns per-line discounts with reasons.
3. At checkout, limited promotions and single-use codes are reserved atomically; reservation ties to the order.
4. Order paid commits; failed or cancelled releases; refunds may return uses depending on policy.
5. Every applied discount is recorded with the promotion version for audit.
6. Failure path: if the redemption store is unavailable, checkout can proceed without limited promotions (show a message) rather than over-redeem.

## 6. Deep dives

### Deep dive 1: rule evaluation

- Represent conditions as a tree (AND, OR, NOT over predicates) compiled into fast checks.
- Index promotions by what they target so each cart checks dozens, not thousands.
- Discount allocation per line item matters for refunds and tax.
- Best-deal search: with few candidates, try combinations within stacking rules and pick the largest discount.

### Deep dive 2: limits under concurrency

- Total limits: atomic decrement in a single counter (or sharded counters with allocations for very hot promotions).
- Per-user limits: a key per (promotion, user) with atomic increment.
- Single-use codes: a conditional update from unused to reserved.
- Reservations expire; a sweeper releases expired ones.

<!-- anim: redis-lock -->

### Deep dive 3: consistency with orders

- Reserve, commit, release is a small saga linked to the order lifecycle.
- Idempotent operations keyed by order id so retries do not double count.
- Budget caps track discount money spent, not just uses.

<!-- anim: tx-saga -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Checkout]:::client --> D1[(SQL rules and counts)]:::db
    end
    subgraph X100[100x]
      C2[Carts]:::client --> E2[Stateless evaluators with in-memory rules]:::svc
      C2 --> R2[Redemption service]:::svc --> K2[(Atomic counters, sharded for hot promos)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Evaluation latency | Many rules | In-memory, indexed candidates |
| Hot counters | Flash coupons | Atomic ops, sharded allocations |
| Over-redemption | Races | Atomic reserve, expiry |
| Code generation | Millions of codes | Batch jobs, random unguessable codes |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Reserve then commit | Count at payment only | Limits respected under races |
| In-memory rules | Query DB per cart | Latency |
| Fail without limited promos | Fail checkout | Revenue continues |

## 9. Senior signals

- Separates evaluation (stateless, fast) from redemption (stateful, atomic).
- Handles limits with atomic counters and reservations.
- Defines stacking and per-line allocation.
- Ties redemptions to the order lifecycle.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify promotion types and limits |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Evaluation |
| 25 to 35 | Redemption and limits |
| 35 to 45 | Order consistency, scaling, trade-offs |

**Common mistakes:** read-then-write limits; evaluating rules in the database; ignoring refunds and cancellations; guessable codes.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Codes | Plus rules | Plus stacking, limits, audit |
| Rules | Hard-coded | Table | Rule trees, indexed, in memory |
| Stacking | Ignored | One coupon | Groups, priority, best deal |
| Limits | Check then write | Locks | Atomic reserve, expiry, per-user keys |
| Orders | Ignored | Commit on pay | Saga with release and refunds |
| Codes | Sequential | Random | Random, batch-generated, single-use states |
| Scale | Ignored | Cache | Stateless evaluators, hot counter sharding |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Caching](../../concepts/04-performance/caching.md)
- [API design](../../concepts/01-foundations/api-design.md)

## References

- Redis documentation, "DECR". https://redis.io/docs/latest/commands/decr/
