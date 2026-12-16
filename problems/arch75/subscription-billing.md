# Design a subscription billing system

> Tier: Arch 75 · Difficulty: medium to hard · Concepts: [idempotency](../../concepts/05-async-events/idempotency.md), [message queues](../../concepts/05-async-events/message-queues.md), [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [caching](../../concepts/04-performance/caching.md)

**In one line:** charge millions of customers the right amount at the right time for recurring plans, with trials, upgrades, usage-based pricing, taxes, failed-payment recovery and accurate revenue reports.

<!-- anim: sb-prorate -->

## 1. Clarify requirements

**Functional**

- Products and plans: monthly or yearly, per seat, tiered, usage-based (metered), add-ons, coupons.
- Subscription lifecycle: trial, active, past due, paused, cancelled; upgrades and downgrades with proration.
- Invoices with line items and taxes; charge saved payment methods; send receipts.
- Dunning: retry failed payments, notify customers, eventually cancel.
- Entitlements: tell products what each customer may use right now.
- Revenue reports (recognised revenue, MRR, churn).

**Non-functional**

- 20M subscriptions; invoices generated on time (within hours of the period end).
- Never charge twice for the same invoice; never miss a renewal.
- Correct to the paisa, auditable, with immutable invoices.
- Entitlement checks fast (milliseconds) and highly available.

**Out of scope:** payment processing internals (see [payment gateway](../arch25/payment-gateway.md)), the tax engine itself (integrate one).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Subscriptions | 20M, many renewing on the 1st of the month | Up to millions of invoices on one day |
| Renewal batch | 5M invoices on the 1st | Spread over hours: about 300 per second |
| Usage events | Metered products: 2B events a day | Aggregated per customer per period |
| Payment retries | 5 to 10% of renewals fail at first | Hundreds of thousands of retries per day |
| Entitlement checks | Every product request | Hundreds of thousands per second, cached |

<!-- anim: est-calc -->

## 3. API design

```text
POST /customers                       {email, tax_location, payment_method}
POST /subscriptions                   Idempotency-Key  {customer_id, plan_id, quantity, trial_days, coupon}
POST /subscriptions/{id}/change       {plan_id, quantity, proration: now | next_period}
POST /subscriptions/{id}/cancel       {at: period_end | now}
POST /usage                           Idempotency-Key  {subscription_item_id, quantity, timestamp}
GET  /invoices/{id}                   -> {lines, tax, total, status: draft | open | paid | void}
GET  /entitlements?customer_id=...    -> {features: {seats: 25, api_calls: 1000000}, valid_until}
Webhooks out: invoice.paid, invoice.payment_failed, subscription.updated
```

## 4. Data model

```mermaid
erDiagram
    PLAN {
        string plan_id PK
        string interval "month, year"
        string pricing "flat, per seat, tiered, metered"
        bigint unit_amount_minor
        string currency
    }
    SUBSCRIPTION {
        string subscription_id PK
        string customer_id
        string status "trialing, active, past_due, canceled"
        date current_period_start
        date current_period_end
        timestamp next_billing_at "indexed"
        int version
    }
    SUBSCRIPTION_ITEM {
        string item_id PK
        string subscription_id FK
        string plan_id FK
        int quantity
    }
    INVOICE {
        string invoice_id PK
        string subscription_id FK
        string status "draft, open, paid, uncollectible, void"
        bigint total_minor
        date period_start
        date period_end
        int attempt_count
        timestamp next_attempt_at
    }
    INVOICE_LINE {
        string line_id PK
        string invoice_id FK
        string description
        bigint amount_minor
        bigint tax_minor
    }
    USAGE_RECORD {
        string item_id FK
        string idempotency_key PK
        bigint quantity
        timestamp ts
    }
    SUBSCRIPTION ||--o{ SUBSCRIPTION_ITEM : has
    SUBSCRIPTION ||--o{ INVOICE : billed_by
    INVOICE ||--o{ INVOICE_LINE : contains
    SUBSCRIPTION_ITEM ||--o{ USAGE_RECORD : meters
```

The unique key `(subscription_id, period_start)` on invoices guarantees one invoice per period even if the scheduler runs twice.

## 5. High-level design

```mermaid
flowchart TB
    APP[Product apps and admin]:::client --> API[Billing API]:::svc
    API --> DB[(Billing DB<br/>customers, subscriptions, invoices)]:::db
    SCH[Billing scheduler<br/>finds due subscriptions]:::svc --> Q[[Invoice jobs]]:::queue
    Q --> INV[Invoice workers<br/>lines, proration, tax]:::svc
    INV --> TAX[Tax engine]:::edge
    INV --> DB
    INV --> PAY[Payment service]:::svc
    PAY --> DUN[Dunning scheduler<br/>retries and emails]:::svc
    USG[Usage events]:::client --> MET[Metering aggregator]:::svc --> DB
    DB --> ENT[Entitlement service + cache]:::cache
    APP --> ENT
    DB --> EV[[Billing events]]:::queue
    EV --> WH[Webhooks]:::svc
    EV --> REV[(Revenue reporting warehouse)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: sb-flow -->

### Renewal

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant I as Invoice worker
    participant D as Billing DB
    participant P as Payments
    participant E as Entitlements
    S->>I: subscription 7781 due
    I->>D: create invoice (unique per period) with lines and tax
    I->>D: finalise invoice, advance period
    I->>P: charge invoice total (key invoice id)
    P-->>I: success
    I->>D: invoice paid
    D-)E: entitlement valid until next period end
```

1. The scheduler scans subscriptions with `next_billing_at` in the past, in small batches, and enqueues one job per subscription.
2. An invoice worker creates the invoice (unique per subscription and period), adds lines for the plan, seats, usage, proration credits and coupons, calls the tax engine, and finalises it.
3. The invoice is charged with the invoice id as idempotency key.
4. On success, the subscription stays active and entitlements extend; on failure, dunning takes over.
5. Failure path: a crashed worker leaves a draft invoice that is resumed, not duplicated; a timed-out charge is resolved by querying the payment service with the same key before retrying.

## 6. Deep dives

### Deep dive 1: time and periods

- Store all times in UTC, with the customer's billing anchor day; months have different lengths ("31st" bills on the last day of shorter months).
- Proration on mid-cycle changes: credit unused time of the old plan and charge remaining time of the new plan (daily or by the second); downgrades usually take effect at period end to avoid refunds.
- Trials end into either a paid invoice or cancellation; payment method collection rules decide which.

### Deep dive 2: correctness and immutability

<!-- anim: idempotent-retry -->

- Invoices are drafts until finalised; after that they never change. Corrections are credit notes or new invoices, which keeps the audit trail and tax records clean.
- Exactly-once billing comes from unique constraints (one invoice per period) and idempotency keys on charges, not from hoping the scheduler runs once.
- Money is integer minor units; rounding rules are defined per currency and applied per line.

### Deep dive 3: dunning, entitlements and revenue

<!-- anim: js-buckets -->

- Dunning retries on a schedule tuned to recover payments (for example days 1, 3, 5, 7, at different times), with emails and in-app prompts to update the card. Card updater services refresh expired cards automatically.
- Entitlements are a separate, cached view of "what the customer may use", updated from billing events, so products never call the billing database in their request path. A grace period avoids cutting access the moment a payment fails.
- Revenue recognition spreads a yearly payment over 12 months; reports (MRR, churn, deferred revenue) are built in the warehouse from billing events.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Cron job at midnight]:::svc --> D1[(DB: loop over all subscriptions)]:::db
    end
    subgraph X100[100x]
      S2[Sharded scheduler scans]:::svc --> Q2[[Invoice job queue]]:::queue --> W2[Autoscaled invoice workers]:::svc
      W2 --> D2[(Billing DB, sharded by customer)]:::db
      W2 --> P2[Payments with rate limits]:::svc
      D2 --> E2[(Entitlement cache)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| First-of-month spike | Millions due at once | Spread over the day, queue, autoscale |
| Payment provider limits | Burst of charges | Rate-limited workers, spread retries |
| Usage aggregation | Billions of events | Stream pre-aggregation per item per hour |
| Entitlement reads | Every request | Cache from events, grace periods |
| Reporting queries | Finance dashboards | Warehouse, not the billing DB |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Immutable finalised invoices | Editable invoices | Audit and tax compliance |
| Unique invoice per period | Rely on scheduler running once | Exactly-once billing |
| Grace period on failures | Cut access at once | Most failures recover; better experience |
| Separate entitlement service | Products query billing | Speed and isolation |
| Downgrades at period end | Immediate with refunds | Simpler, fewer refunds |

## 9. Senior signals

- Treats time (periods, anchors, proration) as a first-class problem.
- Guarantees one invoice and one charge per period with constraints and keys.
- Keeps invoices immutable with credit notes for corrections.
- Designs dunning as a recovery funnel.
- Separates entitlements from billing.
- Smooths the first-of-month spike.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify plan types, lifecycle, usage, taxes |
| 5 to 10 | Estimate subscriptions, spikes, usage |
| 10 to 17 | API and data model |
| 17 to 27 | Renewal path: scheduler, invoices, charges |
| 27 to 33 | Proration and plan changes |
| 33 to 40 | Dunning and entitlements |
| 40 to 45 | Reporting, scaling, trade-offs |

**Common mistakes:** one cron loop over all subscriptions; charging without idempotency; editing issued invoices; products checking billing synchronously.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Charge monthly | Plus plans and trials | Plus usage, proration, tax, dunning, entitlements |
| Data model | Payments table | Subscriptions + invoices | Items, lines, usage, unique per period |
| Renewal | Cron | Queue | Scheduler, idempotent invoice creation and charge |
| Time | Ignored | Periods | Anchors, proration, time zones |
| Failures | Ignored | Retry | Dunning schedule, grace, card updates |
| Entitlements | Ignored | Check DB | Separate cached service from events |
| Reporting | Ignored | Totals | Revenue recognition in a warehouse |

## 12. Concepts used

- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Caching](../../concepts/04-performance/caching.md)

## References

- Stripe documentation, "How subscriptions work". https://docs.stripe.com/billing/subscriptions/overview
- Stripe documentation, "Prorations". https://docs.stripe.com/billing/subscriptions/prorations
- Stripe documentation, "Automate payment retries" (Smart Retries). https://docs.stripe.com/billing/revenue-recovery/smart-retries
