# Design multi-currency payments

> Tier: More problems · Difficulty: hard · Concepts: [idempotency](../../concepts/05-async-events/idempotency.md), [distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md), [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md), [caching](../../concepts/04-performance/caching.md)

**In one line:** let buyers pay in their own currency while merchants are paid in theirs, with locked exchange-rate quotes, exact integer money handling, a per-currency double-entry ledger, and daily reconciliation against banks and payment providers.

<!-- anim: mc-fx -->

## 1. Clarify requirements

**Functional**

- Show prices in the buyer's currency; charge in that currency; settle to the merchant in their currency.
- Exchange-rate quotes with an expiry; the buyer pays what they saw.
- Refunds, partial refunds and chargebacks in the original currency.
- Merchant balances per currency; payouts to bank accounts on a schedule.
- Reports for finance: FX revenue, fees, gains and losses.

**Non-functional**

- Correctness first: every unit of money accounted for; ledger always balances per currency.
- Exactly-once effects despite retries and webhooks arriving twice.
- Charge path under 1 second (excluding the card network).
- Auditability for years; immutable records.

**Out of scope:** card network internals, fraud models, tax calculation.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Payments | 2K per second peak, 50M per day | Sharded ledger, append-only |
| Ledger entries | About 6 per payment (FX legs, fees) | 300M rows per day |
| Rates | 150 currencies, refresh every few seconds | Tiny, cached everywhere |
| Settlement files | Hundreds per day from providers | Batch reconciliation jobs |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/fx/quotes  {from: "USD", to: "INR", amount_minor: 4900}  -> {quote_id, rate, buyer_amount_minor, expires_at}
POST /v1/payments  {order_id, quote_id, amount_minor, currency, payment_method}  (Idempotency-Key)
POST /v1/payments/{id}/capture | /refund  {amount_minor}
GET  /v1/merchants/{id}/balances  -> [{currency, available_minor, pending_minor}]
POST /v1/payouts  {merchant_id, currency}
Webhooks in: provider authorization, capture, settlement, chargeback
```

## 4. Data model

```mermaid
erDiagram
    FX_QUOTE {
        string quote_id PK
        string base
        string quote_currency
        decimal rate
        decimal mid_rate
        timestamp expires_at
    }
    PAYMENT {
        string payment_id PK
        string order_id
        string quote_id FK
        bigint amount_minor
        string currency
        string state
    }
    JOURNAL {
        string journal_id PK
        string payment_id FK
        timestamp posted_at
    }
    ENTRY {
        string entry_id PK
        string journal_id FK
        string account_id
        string currency
        bigint debit_minor
        bigint credit_minor
    }
    PAYMENT ||--o{ JOURNAL : posts
    JOURNAL ||--|{ ENTRY : contains
    FX_QUOTE ||--o{ PAYMENT : prices
```

## 5. High-level design

```mermaid
flowchart TB
    B[Buyer checkout]:::client --> API[Payments API]:::edge
    API --> FX[FX quote service]:::svc --> RC[(Rates cache)]:::cache
    LP[Rate providers]:::client --> FX
    API --> PAY[Payment orchestrator]:::svc --> PSP[Card networks and local methods]:::edge
    PAY --> LED[(Ledger: append-only journals<br/>per-currency accounts)]:::db
    PAY --> OB[[Outbox events]]:::queue --> BAL[Balances and reporting]:::svc
    PSP --> REC[Reconciliation jobs]:::svc --> LED
    BAL --> PO[Payouts and treasury]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: mc-flow -->

### Paying with a locked quote

```mermaid
sequenceDiagram
    participant B as Buyer
    participant F as FX quotes
    participant P as Orchestrator
    participant N as Card network
    participant L as Ledger
    B->>F: quote USD 49.00 in INR
    F-->>B: quote id, INR 4137.96, valid 10 min
    B->>P: pay with quote id and idempotency key
    P->>N: authorize 413796 paise
    N-->>P: approved
    P->>L: journal with INR, FX and USD entries
    P-->>B: success
```

1. The FX service blends provider rates into a mid rate, adds a margin, and issues quotes with ids and short expiries.
2. Checkout pays with a quote id; an expired quote is re-quoted, never silently changed.
3. The orchestrator authorizes in the buyer's currency, stores money as integer minor units with a currency code, and records state transitions.
4. Each state change posts a balanced journal to the ledger (per currency), with FX legs between currencies at the locked rate.
5. Outbox events update merchant balances and reports; payouts run from balances in the merchant's currency.
6. Failure path: a timeout after sending the authorization leaves the outcome unknown; the orchestrator queries the provider by its idempotency reference before retrying, and reconciliation catches anything missed.

## 6. Deep dives

### Deep dive 1: money representation and rounding

- Integer minor units per currency, with the exponent from ISO 4217 (yen 0, dollar 2, dinar 3).
- Rates as decimals with enough precision; round once, at a defined step, with a defined rule (and record it).
- Never use floats; never mix currencies in one sum.

### Deep dive 2: the ledger

- Double entry: each journal's debits equal credits within each currency.
- FX is two currencies' worth of entries linked by a conversion account; FX gains and losses go to their own accounts.
- Append-only; corrections are new reversing journals.
- Balances are derived (and cached), never edited directly.

<!-- anim: pg-ledger -->

### Deep dive 3: exactly once and reconciliation

- Idempotency keys on every inbound request and webhook; deduplicate provider events by their ids.
- Outbox pattern so ledger writes and emitted events never disagree.
- Daily reconciliation matches provider settlement files and bank statements line by line; differences become tracked breaks.
- Refund policy for rate moves decided up front (usually refund the original local amount; the platform takes the FX difference).

<!-- anim: idempotent-retry -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Payments app]:::svc --> D1[(One SQL DB)]:::db
    end
    subgraph X100[100x]
      O2[Orchestrators]:::svc --> L2[(Ledger sharded by account)]:::db
      O2 --> Q2[[Outbox stream]]:::queue --> B2[Balance and report builders]:::svc
      F2[FX quotes]:::svc --> C2[(Rates cache)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Hot ledger accounts | Platform FX or fee accounts get every payment | Split into sub-accounts, sum when reading |
| Ledger size | Hundreds of millions of rows per day | Partition by time and account, archive |
| Rate provider outage | Feed stops | Last good rate with max age, then stop quoting that pair |
| Unknown outcomes | Network timeouts | Status query, idempotent retry, reconciliation |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Locked quotes | Convert at settlement rate | Buyer sees a firm price |
| Integer minor units | Decimals or floats | Exact, per-currency precision |
| Append-only ledger | Update balances in place | Audit and correctness |

## 9. Senior signals

- Separates quote, charge, ledger and settlement, with ids linking them.
- Handles minor units and rounding explicitly per currency.
- Uses a per-currency double-entry ledger with FX accounts.
- Plans for unknown outcomes, duplicates and reconciliation.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify currencies, settlement, refunds |
| 5 to 10 | Estimate |
| 10 to 15 | API and data model |
| 15 to 25 | Quote and charge flow |
| 25 to 35 | Ledger and FX accounting |
| 35 to 45 | Idempotency, reconciliation, scaling, trade-offs |

**Common mistakes:** floats for money; one global balance column; converting at different moments without recording the rate; no plan for refunds after the rate moves.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Charge a card | Plus currencies | Plus settlement, refunds, payouts |
| Money model | Floats | Decimals | Integer minor units per currency |
| FX | Live rate at charge | Stored rate | Quotes with ids, expiry, margin |
| Ledger | Balance column | Single entry | Per-currency double entry, append-only |
| Exactly once | Ignored | Retries | Idempotency keys, outbox, dedupe webhooks |
| Reconciliation | None | Manual | Automated matching, tracked breaks |
| Scale | Ignored | Replicas | Sharded ledger, hot account splitting |

## 12. Concepts used

- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md)
- [Caching](../../concepts/04-performance/caching.md)

## References

- ISO, "ISO 4217 Currency codes". https://www.iso.org/iso-4217-currency-codes.html
