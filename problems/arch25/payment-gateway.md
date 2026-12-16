# Design a payment gateway

> Tier: Arch 25 · Difficulty: hard · Concepts: [idempotency](../../concepts/05-async-events/idempotency.md), [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md), [security basics](../../concepts/08-specialised/security-basics.md), [event sourcing](../../concepts/05-async-events/event-sourcing-cqrs.md), [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md)

**In one line:** build Stripe- or Razorpay-style payments: merchants accept cards and other methods through one API, every payment is charged exactly once, money is tracked to the paisa in a ledger, and merchants get paid out correctly.

<!-- anim: pg-flow -->

## 1. Clarify requirements

**Functional**

- Merchants create payments (authorise, capture, void), refunds and see payment status.
- Payment methods: cards first; UPI, wallets and net banking through the same abstraction.
- Webhooks to merchants on state changes.
- Ledger of all money movements; daily settlement and payouts to merchants; reconciliation with banks.

**Non-functional**

- Correctness over everything: no double charges, no lost payments, books always balance.
- Availability: 99.99% for the payment API; degraded external providers must not take us down.
- Throughput: 5k payments per second at peak (festive sales).
- Security and compliance: PCI DSS for card data; encryption; audit trail.
- Latency: dominated by banks (1 to 3 s); our own overhead under 100 ms.

**Out of scope:** fraud model internals (mention risk scoring), being a card network or bank, subscriptions billing.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Payments | 100M per day | About 1.2k per second average, 5k peak |
| Payment records | 100M × 2 KB × 365 | About 73 TB per year, kept for years |
| Ledger entries | About 4 lines per payment | 400M lines per day |
| External calls | Each payment 1 to 3 provider calls, 1 to 3 s each | About 15k concurrent outstanding calls at peak |
| Webhooks | About 2 per payment | 200M per day, retried with backoff |

The concurrency of slow external calls (Little's law: 5k per second × 3 s) drives thread and connection design more than CPU.

<!-- anim: pg-ledger -->

## 3. API design

```text
POST /v1/payment_intents     {amount: 199900, currency: "INR", merchant_order_id, capture: "manual"}
     Idempotency-Key: o-51   -> {id: "pi_9", status: "requires_payment_method", client_secret}
POST /v1/payment_intents/{id}/confirm   {payment_method: "pm_tok_…"}   (from the gateway's hosted form or SDK)
POST /v1/payment_intents/{id}/capture   {amount?}
POST /v1/payment_intents/{id}/cancel
POST /v1/refunds             {payment_intent, amount}   Idempotency-Key: …
GET  /v1/payment_intents/{id}

Webhook -> merchant: POST {event: "payment_intent.succeeded", data, signature header}
```

Amounts are integers in the smallest currency unit (paise), never floating point. Card numbers are captured by the gateway's own form or SDK and turned into tokens, so the merchant's servers stay out of PCI scope.

## 4. Data model

```mermaid
erDiagram
    PAYMENT_INTENT {
        string id PK
        string merchant_id
        bigint amount_minor
        string currency
        string status "created, auth_pending, authorized, captured, failed, unknown, refunded"
        string idempotency_key "unique per merchant"
        string provider_ref
        int version
    }
    PAYMENT_ATTEMPT {
        string attempt_id PK
        string payment_intent_id FK
        string provider
        string request_hash
        string response_code
        timestamp sent_at
    }
    LEDGER_ENTRY {
        bigint entry_id PK
        string journal_id "groups balanced lines"
        string account "merchant_payable, fees, receivable"
        bigint amount_minor "signed"
        string payment_intent_id
        timestamp created_at
    }
    CARD_VAULT {
        string token PK
        bytes pan_encrypted "HSM-managed keys"
        string fingerprint
        string last4
    }
    PAYMENT_INTENT ||--o{ PAYMENT_ATTEMPT : tries
    PAYMENT_INTENT ||--o{ LEDGER_ENTRY : moves
```

- Payment state lives in a relational database with strict transactions; transitions use compare-and-set on `version` and only move forward along an allowed state machine.
- The ledger is append-only: entries are never updated; corrections are new entries. Each journal's lines sum to zero.
- Card numbers live only in a separate, locked-down vault service.

## 5. High-level design

```mermaid
flowchart TB
    M[Merchant servers]:::client --> GW[API gateway<br/>auth, rate limits]:::edge
    B[Customer browser / app]:::client --> HF[Hosted fields / SDK]:::edge --> VLT[Card vault<br/>PCI zone, HSM]:::bad
    GW --> PS[Payment service<br/>state machine, idempotency]:::svc
    PS --> PDB[(Payments DB)]:::db
    PS --> RISK[Risk scoring]:::svc
    PS --> RT[Provider router<br/>success rate, cost, health]:::svc
    RT --> A1[Acquirer A adapter]:::edge
    RT --> A2[Acquirer B adapter]:::edge
    RT --> UPI[UPI / wallet adapters]:::edge
    A1 -.detokenize.-> VLT
    PS --> OB[[Outbox events]]:::queue
    OB --> LED[Ledger service]:::svc --> LDB[(Append-only ledger)]:::db
    OB --> WH[Webhook dispatcher<br/>retries, signatures]:::svc --> M
    REC[Reconciliation jobs<br/>settlement files vs ledger]:::svc --> LDB
    PAYO[Payouts]:::svc --> LDB
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Confirm a payment

```mermaid
sequenceDiagram
    participant M as Merchant
    participant P as Payment service
    participant D as Payments DB
    participant R as Router and adapter
    participant A as Acquirer and issuer
    participant L as Ledger
    M->>P: confirm pi_9 (idempotency key)
    P->>D: status auth_pending (compare and set)
    P->>R: authorize with token
    R->>A: auth request with unique reference
    A-->>R: approved
    R-->>P: approved, provider ref
    P->>D: status authorized and outbox event
    P-->>M: authorized
    P--)L: journal entries on capture
```

1. The customer's card is tokenised by the gateway's hosted form; the merchant only sees a token.
2. The merchant creates and confirms a payment with an idempotency key; the payment service records state before every external call.
3. Risk scoring runs; the router picks a provider; the adapter talks to the acquirer with a unique reference.
4. The result updates state with compare-and-set; an outbox event drives the ledger and webhooks.
5. Failure path: timeouts put the payment into `unknown`, resolved by status inquiries or reversals, never by blind retries; nightly reconciliation compares acquirers' settlement files with the ledger and flags differences.

## 6. Deep dives

### Deep dive 1: exactly-once charging

- **Idempotency keys** at the API: store (merchant, key) → request hash and response; a repeat returns the saved response; a different request with the same key is rejected.
- **State before side effect:** write `auth_pending` before calling out, so a crash leaves evidence to reconcile.
- **Unique provider reference** per attempt so the acquirer can de-duplicate too, and so status inquiries can find it.
- **Unknown outcomes** are normal (timeouts): never retry as a new charge; query status, reverse if needed, and only then mark final.

<!-- anim: idempotent-retry -->

### Deep dive 2: the ledger and reconciliation

- Double-entry: every movement debits one account and credits another by the same amount; the sum over all accounts is always zero. Bugs show up as imbalances instead of silently creating money.
- Append-only, immutable entries give a full audit trail (a form of event sourcing); balances are derived (and cached as snapshots).
- Reconciliation runs at three levels: our payments vs our ledger, our ledger vs acquirer settlement files, and bank statements vs payouts. Breaks go to an operations queue.
- Payouts: settle merchants on a schedule (T+1 or T+2) from ledger balances, minus fees, refunds and chargebacks.

<!-- anim: es-replay -->

### Deep dive 3: reliability, routing and security

- Provider routing by success rate, cost and health; circuit breakers per provider; fail over to a second acquirer when one degrades.
- Webhooks: signed (HMAC), retried with exponential backoff for days, delivered at least once; merchants must de-duplicate by event id.
- Security: PCI scope minimised to the vault; keys in HSMs; network segmentation; strict access control and audit logs; tokenisation everywhere else.
- Consistency: payments data in a strongly consistent store with synchronous replication across zones; never lose an acknowledged state change.

<!-- anim: breaker-sim -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      M1[Merchants]:::client --> S1[Payment app]:::svc --> D1[(One Postgres)]:::db
      S1 --> P1[One acquirer]:::edge
    end
    subgraph X100[100x]
      M2[Merchants]:::client --> S2[Stateless payment services]:::svc --> D2[(Sharded by merchant, sync replicas)]:::db
      S2 --> R2[Router across many providers]:::edge
      S2 --> L2[(Ledger, partitioned by account and time)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Slow providers | Thousands of in-flight calls | Async I/O, bulkheads per provider, timeouts |
| One acquirer down | Outage or degradation | Multi-acquirer routing, breakers |
| Payments DB writes | Festive peaks | Shard by merchant, keep transactions short |
| Ledger size | Billions of lines | Partition by time, balance snapshots |
| Webhook backlog | Merchant endpoints down | Per-merchant queues, backoff, dead letters |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Strong consistency for payment state | Eventual consistency | Money cannot be approximately right |
| Append-only double-entry ledger | Balance columns updated in place | Auditability, catch errors |
| Unknown state + reconciliation | Retry on timeout | Retries risk double charges |
| Hosted fields and vault | Merchants send card numbers | Shrinks PCI scope and risk |
| Async ledger via outbox | Ledger write in the API call | Keeps the API fast while guaranteeing the entry |

## 9. Senior signals

- Treats idempotency and the unknown-outcome case as central.
- Uses integer minor units and a double-entry, append-only ledger.
- Designs reconciliation as part of the system, not an afterthought.
- Minimises PCI scope with tokenisation and a vault.
- Plans multi-provider routing with breakers and bulkheads.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify methods, flows (auth, capture, refund), guarantees |
| 5 to 10 | Estimate rates, concurrency of external calls, storage |
| 10 to 15 | API with idempotency and data model |
| 15 to 25 | Payment flow and state machine |
| 25 to 33 | Exactly-once: idempotency, timeouts, unknown states |
| 33 to 40 | Ledger, reconciliation, payouts |
| 40 to 45 | Security, routing, trade-offs |

**Common mistakes:** floating-point money; retrying a timed-out charge as new; updating balances in place with no journal; storing card numbers in the main database.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Charge cards | Plus refunds, webhooks | Plus correctness, compliance, settlement |
| Payment flow | Single call | Auth and capture | State machine with CAS, state before side effects |
| Idempotency | Ignored | Keys | Keys, request hashes, provider refs, unknown state |
| Ledger | Balance column | Ledger table | Double-entry, append-only, derived balances |
| Reconciliation | Ignored | Mentioned | Three-way recon with break handling |
| Security | Ignored | Encryption | Tokenisation, vault, HSM, PCI scope |
| Reliability | Ignored | Retries | Routing, breakers, bulkheads, webhook retries |

## 12. Concepts used

- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)
- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Circuit breaker](../../concepts/06-transactions-resilience/circuit-breaker.md)

## References

- Stripe Engineering, "Designing robust and predictable APIs with idempotency", 2017. https://stripe.com/blog/idempotency
- Stripe documentation, "Payment Intents API". https://docs.stripe.com/payments/payment-intents
- Square Engineering, "Books: an immutable double-entry accounting database service", 2019. https://developer.squareup.com/blog/books-an-immutable-double-entry-accounting-database-service/
- PCI Security Standards Council, "PCI DSS". https://www.pcisecuritystandards.org/standards/pci-dss/
