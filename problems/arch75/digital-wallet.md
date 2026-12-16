# Design a digital wallet

> Tier: Arch 75 · Difficulty: hard · Concepts: [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md), [idempotency](../../concepts/05-async-events/idempotency.md), [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md), [sharding](../../concepts/03-distributing-data/sharding.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** a stored-value wallet (like Paytm or PayPal balance) where people top up from their bank, pay merchants and friends instantly, and withdraw, with every rupee accounted for and no double spending.

<!-- anim: dw-race -->

## 1. Clarify requirements

**Functional**

- Top up from bank accounts, UPI or cards; withdraw to a bank account.
- Pay friends (P2P) and merchants (QR codes, online checkout) from the balance.
- Transaction history, receipts, refunds.
- KYC levels with limits (balance cap, monthly inflow).
- Freeze accounts, dispute handling.

**Non-functional**

- 200M users; 20K transactions per second at peak.
- Strong consistency for balances: no double spend, no negative balances.
- Payment confirmation under 1 second for internal transfers.
- Exactly-once effect for every money movement despite retries.
- Regulatory audit trail; daily reconciliation with banks.

**Out of scope:** card issuing, lending, the merchant's own checkout pages.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Transactions | 300M a day, peaks 20K per second | Mostly internal transfers and merchant payments |
| Ledger lines | 2 to 3 per transaction | About 1B lines a day |
| Storage | 1B × 150 bytes | 150 GB a day, about 55 TB a year |
| Wallet rows | 200M plus merchants | Sharded by wallet id |
| Hot wallets | Big merchants receive thousands of payments per second | Credit-only hot accounts need special handling |
| External calls | Top-ups and withdrawals | Slow (seconds), asynchronous, with webhooks |

<!-- anim: latency-ladder -->

## 3. API design

```text
POST /topups        Idempotency-Key  {amount, source: upi | card | netbanking}      -> {topup_id, status: pending, redirect}
POST /transfers     Idempotency-Key  {to_wallet | to_vpa, amount, note, pin_token}   -> {transfer_id, status: completed | declined}
POST /payments      Idempotency-Key  {merchant_id, order_ref, amount}                -> {payment_id, status}
POST /withdrawals   Idempotency-Key  {bank_account_id, amount}                        -> {withdrawal_id, status: processing}
GET  /wallet        -> {balance, held, limits}
GET  /transactions?cursor=...
Webhooks in: gateway top-up results, bank payout results (signed, retried)
```

## 4. Data model

```mermaid
erDiagram
    WALLET {
        bigint wallet_id PK
        bigint user_id
        string kyc_level
        bigint balance_minor "cached"
        bigint held_minor
        string status "active, frozen"
        bigint version
    }
    TRANSFER {
        uuid transfer_id PK
        string idempotency_key UK
        string type "topup, p2p, merchant, withdrawal, refund"
        string status
        bigint amount_minor
    }
    LEDGER_LINE {
        bigint line_id PK
        uuid transfer_id FK
        bigint account_id
        bigint amount_minor "signed"
        timestamp at
    }
    EXTERNAL_TXN {
        string provider_ref PK
        uuid transfer_id FK
        string provider
        string status
    }
    WALLET ||--o{ LEDGER_LINE : "changed by"
    TRANSFER ||--|{ LEDGER_LINE : has
    TRANSFER ||--o| EXTERNAL_TXN : "linked to"
```

Internal accounts (bank settlement, fees, transit, merchant settlement) live in the same ledger, so every transfer balances to zero (see [banking ledger](../arch50/banking-ledger.md)).

## 5. High-level design

```mermaid
flowchart TB
    APP[Wallet app]:::client --> GW[API gateway<br/>auth, device binding]:::edge
    GW --> WS[Wallet service<br/>limits, idempotency]:::svc
    WS --> RISK[Risk engine]:::svc
    WS --> LED[(Ledger DB shards<br/>wallets + lines)]:::db
    WS --> PG[Payment gateways and banks<br/>top-ups, payouts]:::edge
    PG -->|webhooks| WS
    LED --> OB[Outbox relay]:::svc --> EV[[Wallet events]]:::queue
    EV --> HIST[(History and search read model)]:::cache
    EV --> NOT[Notifications]:::svc
    EV --> MS[Merchant settlement batches]:::svc
    REC[Reconciliation with bank files]:::svc --> LED
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: dw-flow -->

### P2P transfer across shards

```mermaid
sequenceDiagram
    participant A as App
    participant W as Wallet service
    participant S1 as Shard of Asha
    participant S2 as Shard of Ben
    A->>W: send 400 to Ben (key p-17)
    W->>S1: debit Asha 400 if balance allows, credit transit, record step 1
    S1-->>W: ok
    W->>S2: debit transit, credit Ben 400 (key p-17 step 2)
    S2-->>W: ok
    W-->>A: completed
    Note over W,S2: if step 2 keeps failing, a recovery job retries it, it never reverses silently
```

1. Every request carries an idempotency key; the wallet service stores the key with the result.
2. Risk checks and KYC limits run before any money moves.
3. Same-shard transfers are one ACID transaction: conditional debit, credit, ledger lines, outbox event.
4. Cross-shard transfers are a two-step saga through a transit account; each step is idempotent, and a recovery job completes stuck transfers.
5. Failure path: top-ups are credited only on a verified success webhook or status poll; withdrawals debit first into a "payout pending" account and are reversed only when the bank confirms failure.

## 6. Deep dives

### Deep dive 1: no double spending

- A debit must check and decrement in one atomic step: a conditional update (`balance >= amount`) or a row lock. Reading the balance and then writing it in separate steps lets two concurrent payments both pass.
- Keep a cached balance on the wallet row updated in the same transaction as the ledger lines, and verify it against the sum of lines in background jobs.
- Holds (for pending merchant captures or withdrawals) reduce available balance without moving money yet.

### Deep dive 2: talking to banks and gateways

<!-- anim: idempotent-retry -->

- External systems are slow and unreliable: every request has an idempotency key, every webhook is verified and de-duplicated by provider reference, and every "unknown" result is resolved by polling status, never by guessing.
- Top-ups: never credit on the client's word ("payment succeeded" from the app); only on a server-side confirmation.
- Daily reconciliation compares every external movement with bank and gateway settlement files and resolves breaks with adjusting entries.

### Deep dive 3: hot merchants and scaling

<!-- anim: shard-skew -->

- Shard wallets by wallet id. Most P2P traffic crosses shards, so the transit-account saga is the normal path, not the exception.
- A large merchant receiving thousands of payments per second makes its wallet row hot. Merchant accounts are credit-only in the hot path: lines are inserted without locking the balance row (or into N sub-accounts), and the balance is aggregated periodically; merchant settlement to their bank runs in batches.
- History reads go to a read model built from events, not the ledger shards.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> S1[Wallet service]:::svc --> D1[(One SQL DB)]:::db
    end
    subgraph X100[100x]
      A2[App]:::client --> S2[Wallet service pool]:::svc
      S2 --> L2[(Ledger shards by wallet)]:::db
      S2 --> M2[(Merchant sub-accounts)]:::db
      L2 --> E2[[Events]]:::queue --> H2[(History read model)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Single database | Tens of thousands of transfers per second | Shard by wallet id |
| Cross-shard transfers | Most P2P | Transit account saga with recovery |
| Hot merchant rows | Big sales | Credit-only lines, sub-accounts, batch settlement |
| External latency | Banks slow or down | Async flows, webhooks, polling, timeouts |
| History queries | Heavy users | Read model from events |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Double-entry ledger | Balance column only | Audit and self-checking |
| Saga with transit account | Two-phase commit across shards | Availability, simpler failure handling |
| Credit only on confirmed webhooks | Trust client callbacks | Fraud and lost money |
| Debit first on withdrawals | Debit after bank confirms | Prevents spending money already sent |
| Idempotency keys everywhere | Client discipline | Retries are certain |

## 9. Senior signals

- Shows the double-spend race and fixes it atomically.
- Uses a ledger with internal accounts.
- Treats external payment flows as asynchronous and unreliable.
- Designs cross-shard transfers with idempotent steps and recovery.
- Handles hot merchant accounts.
- Includes reconciliation and KYC limits.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify flows: top-up, P2P, merchant, withdraw |
| 5 to 10 | Estimate transactions and hot accounts |
| 10 to 15 | API with idempotency keys |
| 15 to 25 | Ledger model and internal transfer path |
| 25 to 33 | Cross-shard saga and external flows |
| 33 to 40 | Hot merchants, scaling, read models |
| 40 to 45 | Reconciliation, risk, trade-offs |

**Common mistakes:** read-check-write balance updates; crediting top-ups from the client callback; two-phase commit across shards; ignoring webhook retries.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Send money | Plus top-up, withdraw | Plus limits, refunds, disputes, audit |
| Data model | Balance column | Transactions table | Double-entry ledger with internal accounts |
| Concurrency | Ignored | Locks | Atomic conditional debit, holds |
| Idempotency | Ignored | Mentioned | Keys on API, steps, webhooks |
| Cross-shard | Ignored | 2PC | Saga via transit account with recovery |
| External flows | Synchronous | Webhooks | Verified webhooks, polling, reconciliation |
| Scale | One DB | Sharding | Hot merchants, read models, settlement batches |

## 12. Concepts used

- [Isolation levels and MVCC](../../concepts/02-databases/isolation-mvcc.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- Stripe, "Designing robust and predictable APIs with idempotency". https://stripe.com/blog/idempotency
- NPCI, "Unified Payments Interface (UPI) product overview". https://www.npci.org.in/what-we-do/upi/product-overview
- Martin Kleppmann, "Designing Data-Intensive Applications", chapter 7 (write skew and serialisability). https://dataintensive.net/
