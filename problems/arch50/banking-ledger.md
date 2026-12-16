# Design a banking ledger

> Tier: Arch 50 · Difficulty: hard · Concepts: [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md), [idempotency](../../concepts/05-async-events/idempotency.md), [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md), [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [sharding](../../concepts/03-distributing-data/sharding.md)

**In one line:** the system of record for who owns how much money: every movement written once, never edited, always balanced, and provable to an auditor years later.

<!-- anim: bl-entries -->

## 1. Clarify requirements

**Functional**

- Create accounts (customer wallets, merchant accounts, internal accounts such as fees and bank settlement).
- Post transfers between accounts: top-ups, payments with fees, refunds, reversals.
- Read an account's balance and its statement (paginated history).
- Holds: reserve money for a card authorisation, then capture or release it.
- Reconcile the ledger against outside statements (banks, card networks) every day.

**Non-functional**

- Correctness above everything: no money created or lost, no double spend, no double posting on retries.
- Strong consistency for balance checks on the debit side.
- Durable and auditable: entries are immutable and kept for 7 to 10 years.
- Throughput: a few thousand transfers per second at peak, with room to grow 10x.
- Available enough for payments (99.99%), but it is better to reject a transfer than to post a wrong one.

**Out of scope:** card network messaging, fraud scoring, interest and loan calculations, the user-facing app.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Accounts | 50M customers, plus merchants and internal accounts | About 60M accounts |
| Transfers | 100M a day | About 1,200 per second on average, 5,000 at peak |
| Lines per transfer | 2 to 4 (payment, fee, tax) | About 300M lines a day |
| Line size | ids, account, amount, currency, timestamps, about 150 bytes | About 45 GB a day, 16 TB a year |
| Retention | 7 years with indexes | Over 100 TB: needs partitioning and cold storage |
| Hot accounts | Fee revenue, settlement accounts | Thousands of writes per second on one row |

<!-- anim: latency-ladder -->

The two numbers to design around: total volume is moderate (one well-tuned relational cluster per shard handles it), but a handful of internal accounts are touched by almost every transfer.

## 3. API design

```text
POST /accounts                     {owner_id, type, currency}          -> {account_id}
POST /transfers                    Idempotency-Key: <uuid>
     {lines: [{account_id, amount_minor, direction}], reference, metadata}
     -> 201 {transfer_id, status: posted}   | 409 insufficient_funds | 422 unbalanced
POST /holds                        Idempotency-Key  {account_id, amount_minor, expires_at}  -> {hold_id}
POST /holds/{id}/capture           {amount_minor}   -> {transfer_id}
POST /holds/{id}/release
GET  /accounts/{id}/balance        -> {posted, pending, available, as_of_entry}
GET  /accounts/{id}/entries?cursor=...&limit=100
```

Amounts are integers in the smallest unit (paise, cents), never floating point. The API rejects any transfer whose lines don't add up to zero per currency.

## 4. Data model

```mermaid
erDiagram
    ACCOUNT {
        bigint account_id PK
        string type "customer, merchant, fee, settlement"
        string currency
        bigint posted_balance "cached sum of lines"
        bigint held_amount
        bigint version "optimistic lock"
        bool allow_negative
    }
    TRANSFER {
        uuid transfer_id PK
        string idempotency_key UK
        string reference
        timestamp posted_at
        string status "posted, reversed"
    }
    ENTRY_LINE {
        bigint line_id PK
        uuid transfer_id FK
        bigint account_id FK
        bigint amount_minor "signed: debit negative"
        bigint balance_after
        timestamp posted_at
    }
    HOLD {
        uuid hold_id PK
        bigint account_id FK
        bigint amount_minor
        timestamp expires_at
        string status
    }
    OUTBOX {
        bigint id PK
        uuid transfer_id
        string event_type
        string payload
    }
    TRANSFER ||--|{ ENTRY_LINE : "has 2 or more"
    ACCOUNT ||--o{ ENTRY_LINE : "is changed by"
    ACCOUNT ||--o{ HOLD : reserves
```

`ENTRY_LINE` is append-only: no `UPDATE`, no `DELETE`, enforced by database permissions. The cached `posted_balance` is a convenience that must always equal the sum of the lines, which a background job checks.

## 5. High-level design

```mermaid
flowchart TB
    C[Apps, card processor, payouts]:::client --> API[Payments API<br/>auth, idempotency keys]:::svc
    API --> L[Ledger service<br/>validates, posts entries]:::svc
    L --> DB[(Ledger DB shards<br/>accounts, transfers, lines, outbox)]:::db
    DB --> R[Outbox relay]:::svc
    R --> K[[Ledger events]]:::queue
    K --> ST[Statements and search]:::svc
    K --> NT[Notifications]:::svc
    K --> WH[(Warehouse, reporting)]:::db
    REC[Reconciliation jobs]:::svc --> DB
    BANK[Bank and network files]:::edge --> REC
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: bl-flow -->

### Posting a payment

```mermaid
sequenceDiagram
    participant A as App
    participant P as Payments API
    participant L as Ledger service
    participant D as Ledger DB
    A->>P: POST transfer, key 7f3a
    P->>D: insert idempotency key (unique) as in progress
    P->>L: post Asha -400, Store +396, Fees +4
    L->>D: BEGIN
    L->>D: SELECT Asha FOR UPDATE, check available balance
    L->>D: INSERT transfer and 3 lines, UPDATE balances, INSERT outbox
    L->>D: COMMIT
    L-->>P: posted, transfer 9182330
    P->>D: store response on key 7f3a
    P-->>A: 201 posted
```

1. The caller sends a transfer with an idempotency key. A unique index on the key makes a second concurrent request wait or fail rather than post twice.
2. The ledger validates: lines balance to zero per currency, accounts exist, currencies match, the debited account is not frozen.
3. One database transaction locks the debited account row, checks `posted_balance - held_amount >= amount`, inserts the transfer and its lines, updates cached balances, and writes an outbox row.
4. After commit, the outbox relay publishes `TransferPosted`; statements, notifications and the warehouse are built from these events.
5. Failure path: if the transaction aborts, nothing is written and the key is released for a retry; if the response is lost, the retry finds the stored result; mistakes are fixed by posting a reversing transfer, never by editing.

## 6. Deep dives

### Deep dive 1: double-entry and immutability

- Every transfer is a set of lines that sum to zero. "Money in" for one account is "money out" for another, including internal ones (bank settlement, fee revenue, suspense). This makes the whole ledger self-checking: the sum of every balance is always zero.
- Lines are never changed. A refund or correction is a new transfer that references the original. The history *is* the ledger, which is what auditors and regulators ask for.
- Balances are derived. The cached balance on the account row is updated in the same transaction as the lines, and a nightly job recomputes it from the lines to catch bugs.
- This is event sourcing in its oldest form: the journal is the source of truth and balances are a projection.

<!-- anim: es-replay -->

### Deep dive 2: concurrency, holds and hot accounts

<!-- anim: isolation-anomalies -->

- **Double spend** is a write-skew problem: two payments both read a balance of ₹500 and both spend ₹400. Fix it by locking the debited account row (`SELECT ... FOR UPDATE`) or with optimistic concurrency on a version column, inside the transaction that inserts the lines.
- **Holds** separate "available" from "posted". A card authorisation creates a hold that lowers available balance; capture turns it into a transfer; expiry releases it. A sweeper releases expired holds.
- **Hot internal accounts** such as fee revenue would serialise every transfer if they were locked. They don't need a balance check (`allow_negative` or never debited in the hot path), so their lines are inserted without locking the row, and their balance is computed periodically. Another option is to split one logical account into N sub-accounts and pick one at random.
- **Lock ordering**: when a transfer debits more than one account, lock rows in account id order to avoid deadlocks.

### Deep dive 3: sharding, cross-shard transfers and reconciliation

<!-- anim: tx-saga -->

- Shard by account id. Most traffic (a customer paying a merchant) touches two shards, so plan for it.
- Option A, keep it simple: one large relational cluster (or a distributed SQL database with serialisable transactions such as Spanner or CockroachDB) so every transfer is one ACID transaction. This is the default answer up to high volumes.
- Option B, custom sharding: post the debit on the payer's shard into a "clearing" account and the credit on the payee's shard from the same clearing account, as two local transactions linked by a transfer id (a saga). Each step is idempotent and the clearing account must net to zero; a monitor alerts on stuck transfers.
- **Reconciliation** compares the ledger with every outside source each day: bank statements, card network settlement files, payment processor reports. Mismatches ("breaks") go to a queue for investigation and are fixed with adjusting entries.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Ledger service]:::svc --> D1[(One Postgres primary<br/>plus sync replica)]:::db
    end
    subgraph X100[100x]
      A2[Ledger service]:::svc --> S1[(Shard: accounts 0 to N)]:::db
      A2 --> S2[(Shard: accounts N to 2N)]:::db
      A2 --> S3[(Sub-accounts for hot internal accounts)]:::db
      S1 --> O2[[Outbox to events]]:::queue
      S2 --> O2
      O2 --> RM[(Read models: statements, search)]:::db
      S1 --> COLD[(Old lines in cold storage)]:::db
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Hot internal accounts | Every transfer touches the fee account | No lock on credit-only accounts, or split into sub-accounts |
| Single primary write rate | Tens of thousands of transfers per second | Shard by account, or distributed SQL |
| Statement queries | Large merchants with millions of lines | Read model built from events, paginate by line id |
| Table size | Years of history | Partition lines by month, move old partitions to cheap storage |
| Cross-shard transfers | Payer and payee on different shards | Clearing accounts and idempotent steps, or one distributed SQL database |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Double-entry, immutable lines | A mutable balance column | Self-checking, auditable, explains every rupee |
| Relational ACID database | Eventually consistent NoSQL | Balance checks need serialisable behaviour on one account |
| Cached balance updated in the same transaction | Sum lines on every read | Fast reads; verified by a nightly recompute |
| Idempotency keys stored with the result | Client promises not to retry | Networks fail; retries must be safe |
| Outbox for events | Publish to Kafka inside the request | No lost or phantom events if one side fails |
| Integer minor units | Floating point | Exact arithmetic |

## 9. Senior signals

- Starts with double-entry and immutability instead of `UPDATE balance`.
- Names the double-spend race and fixes it with a row lock or version check.
- Treats idempotency as part of the API contract.
- Spots the hot internal account and gives a concrete fix.
- Explains reconciliation with outside systems as a first-class part of the design.
- Uses the outbox pattern so downstream views never disagree with the ledger.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify: transfers, holds, currencies, audit, scale |
| 5 to 10 | Estimate volume, storage and the hot accounts |
| 10 to 15 | Double-entry model, API with idempotency keys |
| 15 to 25 | Posting path: one transaction, lock, check, insert, outbox |
| 25 to 33 | Concurrency: double spend, holds, hot accounts |
| 33 to 40 | Scaling: sharding, cross-shard transfers, read models |
| 40 to 45 | Reconciliation, corrections by reversal, trade-offs |

**Common mistakes:** storing only a balance column; floats for money; editing or deleting entries to fix mistakes; publishing events outside the transaction; ignoring retries; making every transfer lock the fee account.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Move money | Plus balances and history | Plus holds, audit, reconciliation, no double spend |
| Data model | Balance column | Transactions table | Double-entry immutable lines, accounts incl. internal ones |
| Posting | Two updates | One transaction | Transaction with lock, check, lines, outbox |
| Idempotency | Ignored | Mentioned | Keys with stored results, unique constraint |
| Concurrency | Ignored | Locks | Write skew, holds, lock ordering, hot accounts |
| Scaling | Bigger DB | Shard | Shard plus cross-shard strategy and read models |
| Operations | None | Backups | Reconciliation, balance recompute, reversals |

## 12. Concepts used

- [Isolation levels and MVCC](../../concepts/02-databases/isolation-mvcc.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Distributed transactions, saga and outbox](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)

## References

- Martin Fowler, "Accounting Patterns" (account, entry, posting rule). https://martinfowler.com/eaaDev/AccountingNarrative.html
- Square Engineering, "Books: an immutable double-entry accounting database service". https://developer.squareup.com/blog/books-an-immutable-double-entry-accounting-database-service/
- Stripe, "Designing robust and predictable APIs with idempotency". https://stripe.com/blog/idempotency
