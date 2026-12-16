# Distributed transactions: 2PC vs Saga

> Module 6: Transactions and resilience · Depth: deep dive · Used in: payment system, e-commerce checkout, hotel and flight booking, digital wallet transfers, ticketing, food delivery orders

**In one line:** when one business action changes data in several databases or services, either lock them all and commit together (two-phase commit) or run a sequence of local transactions and undo the finished ones if a later step fails (saga).

<!-- anim: tx-2pc -->

## 1. The problem it solves

Inside one database, a transaction makes "take money from A and give it to B" all or nothing. As soon as the data lives in different places (an orders database and a payments database, or three microservices each owning its own data), there is no single transaction to wrap around them. If the order is saved but the payment fails, or the payment succeeds but the stock reservation fails, the system is left half done: money taken for an order that does not exist, or an order with no payment.

Distributed transactions are the techniques that restore "all or nothing" across those boundaries, each with a different price in latency, availability and complexity.

## 2. Intuition

Two-phase commit is a wedding ceremony. The officiant asks each partner "do you?" (prepare). Each says "I do" and is now bound: they can't walk away. Only when both have said yes does the officiant declare them married (commit). If the officiant faints after both said "I do" but before the declaration, everyone waits in place, unable to leave.

A saga is booking a holiday yourself. You book the flight, then the hotel, then the car. If the car is unavailable, you don't get a magic undo: you cancel the hotel and then the flight, maybe paying a fee. At any moment in between, the flight is really booked and the world can see it.

## 3. How it works

### Two-phase commit (2PC)

1. **Prepare phase:** the coordinator asks every participant to prepare. Each participant does the work, writes it durably to its log, keeps its locks, and votes yes or no. A yes is a promise to commit if asked, even after a crash.
2. **Commit phase:** if every vote is yes, the coordinator writes "commit" to its log (this is the commit point) and tells everyone to commit. If any vote is no or times out, it tells everyone to abort.

Properties:

- **Atomic and isolated:** other transactions can't see partial results, because locks are held until phase 2.
- **Blocking:** a participant that voted yes cannot decide alone. If the coordinator dies after the votes, participants hold locks until it returns ("in doubt" transactions).
- **Slow:** at least two round trips plus durable log writes on every participant, with locks held throughout. Throughput is limited by the slowest participant.
- **Needs support:** all participants must speak the protocol (XA in relational databases). Most message brokers, caches and third-party APIs do not.

Making the coordinator fault tolerant (running it on a Paxos or Raft group) removes the blocking problem; that is how Google Spanner and CockroachDB commit across shards. Within one such database, you get distributed transactions without writing 2PC yourself.

### Saga

A saga splits the action into steps T1, T2, … Tn, each a **local transaction** in one service. Each step that can be undone has a **compensating transaction** C1, C2, …. If step Tk fails, run Ck-1, …, C1 in reverse order.

- **Compensations are semantic, not rollbacks:** a refund, not "delete the payment row". The original action happened and may have been seen.
- **Pivot transaction:** the step after which the saga is committed to finishing (often the payment). Steps after the pivot must be retried until they succeed, not compensated.
- **No isolation:** other requests can see intermediate state (an order in PENDING, stock reserved). Counter-measures: semantic locks (status fields such as PENDING), commutative updates, re-reading values before acting, and ordering steps so the riskiest come first.
- **Every step and compensation must be idempotent**, because messages are retried.

Two ways to coordinate a saga:

| | Orchestration | Choreography |
| --- | --- | --- |
| How | A central orchestrator tells each service what to do next and tracks the state | Each service listens for events and emits its own; no central controller |
| Pros | Flow is visible in one place; easy to add timeouts and compensation logic | Loose coupling; no extra component |
| Cons | Orchestrator is extra code and a dependency | Flow is spread across services; hard to see, debug or change; risk of cyclic dependencies |
| Tools | Temporal, AWS Step Functions, Camunda, a state machine in your service | Kafka or a broker plus event handlers |
| Use when | More than 3 or 4 steps, or complex failure handling | 2 or 3 steps with simple flows |

<!-- anim: tx-saga -->

### Other options

- **Avoid the distributed transaction:** redraw service boundaries so data that must change together lives in one database. Often the best answer.
- **Transactional outbox:** update your own database and record the event in the same local transaction; other services react asynchronously. This is the building block of choreographed sagas.
- **TCC (try, confirm, cancel):** each service exposes a reservation (try), then confirm or cancel. Like 2PC at the business level, with timeouts on reservations so nothing is held forever.

## 4. Architecture diagram

An orchestrated checkout saga. The orchestrator stores its state durably, so it can resume after a crash.

```mermaid
flowchart TB
    U[Client]:::client --> API[Checkout API]:::svc
    API --> ORC[Saga orchestrator<br/>state machine]:::svc
    ORC <--> SDB[(Saga state<br/>step, status, attempts)]:::db
    ORC -->|commands| Q[Message broker]:::queue
    Q --> ORD[Order service]:::svc
    Q --> INV[Inventory service]:::svc
    Q --> PAY[Payment service]:::svc
    Q --> SHP[Shipping service]:::svc
    ORD --> D1[(Orders DB)]:::db
    INV --> D2[(Inventory DB)]:::db
    PAY --> D3[(Payments DB)]:::db
    SHP --> D4[(Shipping DB)]:::db
    ORD -.replies and events.-> Q
    INV -.replies and events.-> Q
    PAY -.replies and events.-> Q
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

## 5. Workflow

### Saga state machine

```mermaid
stateDiagram-v2
    [*] --> OrderPending
    OrderPending --> StockReserved: reserve ok
    OrderPending --> Cancelled: reserve failed
    StockReserved --> Paid: charge ok
    StockReserved --> ReleasingStock: charge failed
    ReleasingStock --> Cancelled: stock released
    Paid --> Shipped: ship ok, retried until success
    Shipped --> Confirmed
    Confirmed --> [*]
    Cancelled --> [*]
```

### Failure paths to handle

1. **A step times out:** the orchestrator doesn't know whether it happened. It retries with the same idempotency key; the service returns the earlier result if it did happen.
2. **A compensation fails:** retry it with backoff. If it keeps failing (the refund API is down), park the saga in a "needs attention" state and alert; never silently drop it.
3. **The orchestrator crashes:** on restart it loads saga state from its database and continues from the last recorded step. This is why the state store must be durable and each transition recorded before the command is sent (using an outbox).
4. **A user cancels during the saga:** treat it as another event in the state machine; the orchestrator decides whether to compensate or finish first.

## 6. Animation and simulator

The stepper at the top shows two-phase commit: the normal commit, an abort when one participant votes no, and the blocking case when the coordinator crashes between phases. The stepper above runs an orchestrated saga: the happy path, and a payment failure that triggers compensations in reverse order.

## 7. Variants and trade-offs

| | 2PC | Saga |
| --- | --- | --- |
| Consistency | Atomic and isolated | Atomic eventually; no isolation in between |
| Latency | Locks held across network round trips | Each step commits quickly |
| Availability | Any participant or coordinator down blocks the transaction | Steps run when services are available; retries continue later |
| Complexity | In the database or transaction manager | In your code: compensations, idempotency, state machine |
| Works across | Databases that support XA, or one distributed SQL database | Any service, any API, including third parties |
| Good for | Within one distributed database (Spanner, CockroachDB), short transactions | Microservices, long-running business flows (minutes to days) |

## 8. Numbers to remember

| Item | Rough value |
| --- | --- |
| 2PC cost | 2 round trips and 2 or more forced log writes per participant |
| Cross-region 2PC | Each round trip is 50 to 150 ms, with locks held the whole time |
| Saga step | One local transaction, a few ms, plus messaging delay |
| Saga duration | Milliseconds to days (a booking that waits for a hotel's confirmation) |
| Reservation timeout in TCC | Seconds to minutes, so abandoned reservations free themselves |

## 9. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Coordinator dies mid-2PC | Participants hold locks while in doubt | Replicated coordinator log (consensus); timeouts with manual resolution |
| Non-idempotent step | Retry charges twice or reserves twice | Idempotency keys per saga step |
| Compensation impossible | An email was sent, or a third party can't refund | Put irreversible steps after the pivot; send emails only at the end |
| Dirty reads between steps | Another order sees stock that is about to be released | Semantic locks (PENDING), re-check before acting |
| Lost saga | Orchestrator state not saved before sending a command | Persist state and command together (outbox) |
| Cyclic choreography | Services trigger each other in loops; nobody owns the flow | Switch to orchestration for complex flows |

## 10. Used in practice

- **Google Spanner:** 2PC across shards, with each participant and the coordinator being a Paxos group, so the protocol does not block on a single machine failure.
- **Uber Cadence and Temporal:** workflow engines used to orchestrate long-running sagas with durable state, timers and retries.
- **AWS Step Functions:** a managed state machine often used to orchestrate sagas across Lambda functions and services.
- **Payment providers:** model payments as authorise (reserve funds), then capture or void, which is a business-level try, confirm, cancel.

## 11. In the interview

**When to bring it up:** whenever a write touches more than one service or database: checkout, booking, transfers. Interviewers want to hear that you know a single ACID transaction is not available, and that you pick a pattern deliberately.

**30-second explanation:** "Checkout spans order, inventory and payment services, so I'll use an orchestrated saga rather than 2PC, which would hold locks across services and block on failures. The orchestrator persists its state, creates the order as PENDING, reserves stock with an expiry, then charges the card, which is the pivot. If payment fails, it releases stock and cancels the order. Every step is idempotent with a key derived from the saga id. The confirmation email goes out only after the pivot."

**Follow-ups interviewers ask:**

- Why not 2PC? (Blocking, latency, every service must support it, availability drops with each participant.)
- What if a compensation fails? (Retry with backoff, then park and alert; compensations must be idempotent.)
- How do you handle the lack of isolation? (Semantic locks, reservation expiry, ordering steps.)
- Orchestration or choreography? (Orchestration once the flow has more than a few steps.)

## 12. Practice

<details><summary>Q1. Design a money transfer between two users whose wallets are in different shards of your database. Would you use 2PC or a saga?</summary>

If the database is a distributed SQL database (Spanner, CockroachDB, YugabyteDB), use its built-in transaction: it runs a fault-tolerant 2PC for you, and the transfer is atomic and isolated. If the shards are independent databases, use a saga with a ledger: debit A with a PENDING transfer record (hold), credit B, then mark the transfer COMPLETE; if the credit fails, reverse the hold on A. Each step is keyed by the transfer id so retries are safe. Daily reconciliation checks that every transfer's debits and credits balance.

</details>

<details><summary>Q2. In a hotel booking saga, the steps are: reserve room, charge card, send confirmation email, notify the hotel. Where is the pivot, and which order would you choose?</summary>

Order the steps so that everything that can fail for business reasons comes before the pivot and nothing irreversible comes before it. Reserve the room first (with an expiry, compensated by release), then charge the card: the charge is the pivot. After it, notifying the hotel and sending the email are retried until they succeed, never compensated. Sending the email before charging would be a mistake, because you can't unsend it if the charge fails.

</details>

<details><summary>Q3. Two sagas run at the same time and both see the last item in stock. What goes wrong and how do you prevent it?</summary>

If each saga checks stock and later decrements it, both can pass the check and the item is oversold, because sagas give no isolation. Make the reservation itself the atomic local step: `UPDATE stock SET available = available - 1 WHERE sku = ? AND available >= 1` and check the affected row count. Only one saga gets the row; the other fails at the reservation step and compensates its earlier steps. Reservations carry an expiry so a crashed saga does not hold stock forever.

</details>

## 13. Related

- Concepts: [Microservice patterns](microservice-patterns.md), [Idempotency and exactly-once](../05-async-events/idempotency.md), [Consensus](../03-distributing-data/consensus.md), [Transaction isolation and MVCC](../02-databases/isolation-mvcc.md), [Message queue fundamentals](../05-async-events/message-queues.md)
- Problems: payment system, e-commerce checkout, hotel booking, digital wallet, ticket booking

## References

- Garcia-Molina and Salem, "Sagas", ACM SIGMOD 1987. https://www.cs.cornell.edu/andru/cs711/2002fa/reading/sagas.pdf
- Corbett et al., "Spanner: Google's Globally-Distributed Database", OSDI 2012. https://research.google/pubs/spanner-googles-globally-distributed-database-2/
- Richardson, "Pattern: Saga", microservices.io. https://microservices.io/patterns/data/saga.html
- Microsoft Azure Architecture Center, "Saga distributed transactions pattern". https://learn.microsoft.com/en-us/azure/architecture/reference-architectures/saga/saga
- Kleppmann, "Designing Data-Intensive Applications", O'Reilly, 2017, chapter 9 ("Atomic Commit and Two-Phase Commit").
