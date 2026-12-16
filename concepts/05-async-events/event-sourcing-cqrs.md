# Event sourcing and CQRS

> Module 5: Async and events · Depth: standard · Used in: payment system, digital wallet, stock exchange, order management, shopping cart, audit-heavy systems, collaborative editing

**In one line:** event sourcing stores every change as an immutable event and derives current state by replaying them; CQRS splits the model that handles writes from the models that serve reads.

<!-- anim: es-replay -->

## 1. The problem it solves

A normal database row holds only the latest state. If an account balance is 370, the table cannot tell you how it got there, what it was last Tuesday, or which bug changed it. Banks, ledgers, trading systems and regulated businesses need that history, and a separate audit table written "on the side" can drift from the real data.

Separately, one data model rarely serves every need. The write side needs strict rules and normalised data; the read side wants denormalised views for search, dashboards and feeds. Squeezing both into one schema makes both worse.

Event sourcing makes the history the source of truth. CQRS (command query responsibility segregation) lets you build as many read models as you need from that history. They are often used together, but each can be used alone.

## 2. Intuition

An accountant never erases a line in the ledger. If a mistake is made, they add a correcting entry. The balance at any moment is the sum of the entries up to that moment, and the ledger itself is the audit trail. Reports (monthly summaries, tax statements) are produced from the ledger and can be thrown away and rebuilt at any time. The ledger is event sourcing; the separate reports are CQRS read models.

## 3. How it works

### Event sourcing

- **Events** are facts in the past tense: `AccountOpened`, `MoneyDeposited{amount: 100}`, `MoneyWithdrawn{amount: 30}`. They are never updated or deleted.
- Events are grouped into **streams**, one per aggregate (one account, one order). Each event has a sequence number in its stream.
- To handle a **command** (`Withdraw 500`): load the stream, replay events to rebuild the current state, check the business rules, and if the command is valid, append new events. Invalid commands produce no events.
- Appends use **optimistic concurrency**: "append at version 8". If someone else already wrote version 8, the append fails and the command is retried with the fresh state.
- **Snapshots:** replaying 100,000 events for every command is slow, so store the state every N events (say every 500) and replay only the events after the latest snapshot.
- **Projections** subscribe to the event stream and build read models.

### CQRS

- The **command side** validates and records changes (in an event store, or a normal database).
- The **query side** serves reads from one or more read models shaped for each screen or API: a SQL table for "orders by customer", a search index for text search, a cache for the home page.
- Read models are updated asynchronously from events, so they are **eventually consistent**, typically by tens to hundreds of milliseconds.
- A read model can be dropped and rebuilt from the full event history, for example to add a new view or fix a bug.

<!-- anim: cqrs-flow -->

### Diagram

```mermaid
flowchart TB
    U[Client]:::client -->|commands| CMD[Command handler<br/>validate rules]:::svc
    CMD -->|append with expected version| ES[(Event store<br/>append-only streams)]:::db
    CMD -.load stream or snapshot.-> ES
    ES -->|subscribe| PJ1[Projector: balances]:::svc
    ES -->|subscribe| PJ2[Projector: search]:::svc
    ES -->|subscribe| PJ3[Projector: fraud alerts]:::svc
    PJ1 --> RM1[(Balances table)]:::db
    PJ2 --> RM2[(Search index)]:::cache
    PJ3 --> Q[Alert queue]:::queue
    U -->|queries| QRY[Query API]:::svc
    QRY --> RM1
    QRY --> RM2
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### Workflow: a withdrawal

```mermaid
sequenceDiagram
    participant C as Client
    participant H as Command handler
    participant E as Event store
    participant P as Projector
    participant R as Read model
    C->>H: Withdraw 50 from account 7
    H->>E: load snapshot v500 and events 501 to 512
    H->>H: replay, balance = 370, rule check passes
    H->>E: append MoneyWithdrawn 50, expected version 512
    alt version still 512
        E-->>H: ok, now version 513
        H-->>C: accepted, version 513
    else someone wrote 513 first
        E-->>H: conflict
        H->>H: reload and re-check, then retry
    end
    E->>P: MoneyWithdrawn 50
    P->>R: balance = 320, version 513
```

## 4. Variants and trade-offs

| Benefit | Cost |
| --- | --- |
| Complete audit trail and history by design | More moving parts: event store, projectors, read models |
| Rebuild state at any point in time; debug by replaying | Read models are eventually consistent |
| New read models can be added later from full history | Event schemas live forever; you must version and upcast old events |
| Write and read sides scale and evolve separately | Deleting personal data (GDPR) from an immutable log needs care, such as encrypting per user and deleting the key |
| Natural fit for publishing events to other services | Harder for simple CRUD; most of a system does not need it |

| Option | When it fits |
| --- | --- |
| Plain CRUD | Most features; history isn't a core requirement |
| CRUD plus an audit log or CDC stream | You need history for compliance but not to derive state |
| CQRS without event sourcing | Reads and writes have very different shapes (write to Postgres, read from Elasticsearch fed by CDC) |
| Event sourcing with CQRS | Ledgers, wallets, trading, order lifecycles, anything where "how did we get here?" matters |

Event store choices: a relational table `(stream_id, version, type, payload, created_at)` with a unique key on `(stream_id, version)` works well up to large scale; dedicated stores such as EventStoreDB; or Kafka as the transport for projections (Kafka alone is awkward as the store, because it can't check an expected version per stream).

## 5. In the interview

**When to bring it up:** in money, ledger, trading, booking and order systems where history and auditability matter, or when the read side needs several very different views. Do not suggest it for a simple feature; say why you would not use it as well.

**30-second explanation:** "The wallet is event sourced: every credit and debit is an immutable event in the account's stream, appended with an expected version so two concurrent withdrawals can't both pass the balance check. We snapshot every few hundred events. A projector builds a balances table for fast reads, and a second one feeds the transaction history screen. Read models lag by milliseconds, so after a payment we return the new version and the app shows it immediately."

**Follow-ups interviewers ask:**

- How do you fix a wrong event? (Never edit it; append a compensating event, such as `DepositReversed`.)
- How do you change an event's shape? (Version the event type and upcast old versions when reading.)
- What if a projection has a bug? (Fix it, rebuild the read model from the start of the log, then switch reads over.)
- How do you read your own write? (Return the version from the command; the query side waits until the read model reaches that version, or the client applies the change locally.)

## 6. Practice

<details><summary>Q1. Two requests try to withdraw 300 from an account with balance 400 at the same moment. How does an event-sourced design stop both succeeding?</summary>

Both handlers load the stream at version 20 and see balance 400, and both decide the withdrawal is valid. Both then try to append at expected version 20. The event store enforces a unique `(stream_id, version)`, so the first append wins and the second fails with a conflict. The second handler reloads (now version 21, balance 100), re-runs the rule check, and rejects the withdrawal. No locks are held during the business logic.

</details>

<details><summary>Q2. Your product manager wants a new report: "average time between an order being placed and shipped, per warehouse, for the last two years". The system is event sourced. What do you do?</summary>

Write a new projector that listens for `OrderPlaced` and `OrderShipped`, records the time difference per warehouse, and stores the aggregates in a new read model table. Run it from the beginning of the event history to backfill two years of data, then keep it running on new events. No change to the write side or existing read models is needed. In a CRUD system this would be impossible if the old timestamps were overwritten.

</details>

## 7. Related

- Concepts: [Message queue fundamentals](message-queues.md), [Kafka](kafka.md), [Stream processing](stream-processing.md), [Idempotency and exactly-once](idempotency.md), [Transaction isolation and MVCC](../02-databases/isolation-mvcc.md), distributed transactions
- Problems: payment system, digital wallet, stock exchange, shopping cart, hotel booking

## References

- Fowler, "Event Sourcing", 2005. https://martinfowler.com/eaaDev/EventSourcing.html
- Fowler, "CQRS", 2011. https://martinfowler.com/bliki/CQRS.html
- Microsoft Azure Architecture Center, "Event Sourcing pattern". https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing
- Microsoft Azure Architecture Center, "CQRS pattern". https://learn.microsoft.com/en-us/azure/architecture/patterns/cqrs
- Kleppmann, "Designing Data-Intensive Applications", O'Reilly, 2017, chapter 11 ("Event Sourcing" and "State, Streams, and Immutability").
