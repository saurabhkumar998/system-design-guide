# Design an order management system

> Tier: Arch 75 · Difficulty: medium to hard · Concepts: [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md), [idempotency](../../concepts/05-async-events/idempotency.md), [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [message queues](../../concepts/05-async-events/message-queues.md), [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)

**In one line:** the system that takes an order from "place order" through payment, warehouse, shipping and delivery to returns and refunds, coordinating many services without losing or double-processing anything.

<!-- anim: om-states -->

## 1. Clarify requirements

**Functional**

- Create orders from carts: items, prices, taxes, discounts, address, payment method.
- Orchestrate: reserve inventory, take payment, send to fulfilment, track shipment, mark delivered.
- Cancel (before shipping), partial cancel, returns, refunds, exchanges.
- Split orders across warehouses or sellers; partial shipments.
- Customer views order status and history; support staff can act on orders.

**Non-functional**

- 10M orders a day, 5x peaks on sale days.
- No lost orders and no double charges, even with retries and crashes.
- Order placement under 1 s; downstream steps asynchronous.
- Full history of every change for support and audit.

**Out of scope:** payment processing internals (see [payment gateway](../arch25/payment-gateway.md)), inventory internals (see [inventory management](inventory-management.md)), cart and catalogue.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Orders | 10M a day, peaks 5x | About 120 per second average, 600 at peak |
| State changes | About 10 per order (paid, packed, shipped, ...) | 100M events a day |
| Order lines | 3 per order | 30M lines a day |
| Storage | 10M × 5 KB including history | 50 GB a day, about 18 TB a year |
| Order history reads | Customers checking status | Thousands per second, cacheable |

<!-- anim: est-calc -->

Volume is modest. The difficulty is correctness across many services and failure modes.

## 3. API design

```text
POST /orders                     Idempotency-Key  {cart_id, address_id, payment_method_id}
     -> 201 {order_id, status: PAYMENT_PENDING}
GET  /orders/{id}                -> {status, lines: [{sku, qty, status}], shipments, timeline}
POST /orders/{id}/cancel         {lines?: [...], reason}
POST /orders/{id}/returns        {lines, reason}               -> {return_id, label_url}
Internal events consumed: PaymentCaptured, PaymentFailed, ShipmentPacked, ShipmentDelivered, ReturnReceived
Internal events published: OrderPlaced, OrderPaid, OrderCancelled, RefundRequested
```

## 4. Data model

```mermaid
erDiagram
    ORDERS {
        bigint order_id PK
        bigint customer_id
        string status
        int version "optimistic lock"
        bigint total_minor
        string currency
        timestamp placed_at
    }
    ORDER_LINE {
        bigint line_id PK
        bigint order_id FK
        string sku
        int qty
        bigint unit_price_minor
        string status "allocated, shipped, cancelled, returned"
        string shipment_id
    }
    ORDER_EVENT {
        bigint event_id PK
        bigint order_id FK
        string type
        string payload
        string actor
        timestamp at
    }
    SAGA_STEP {
        bigint order_id FK
        string step PK "reserve, pay, fulfil"
        string state "pending, done, compensated"
        int attempts
    }
    OUTBOX {
        bigint id PK
        bigint order_id
        string event_type
        string payload
    }
    ORDERS ||--o{ ORDER_LINE : contains
    ORDERS ||--o{ ORDER_EVENT : history
    ORDERS ||--o{ SAGA_STEP : progress
```

Orders are sharded by order id (or customer id for fast history). Prices are copied onto lines at order time, so later catalogue changes don't alter old orders.

## 5. High-level design

```mermaid
flowchart TB
    C[Checkout and apps]:::client --> OS[Order service<br/>state machine, saga orchestrator]:::svc
    OS --> ODB[(Orders DB<br/>orders, lines, events, outbox)]:::db
    ODB --> RL[Outbox relay]:::svc --> BUS[[Event bus]]:::queue
    OS --> INV[Inventory service]:::svc
    OS --> PAY[Payment service]:::svc
    BUS --> FUL[Fulfilment and warehouses]:::svc
    FUL --> BUS
    BUS --> SHP[Shipping carriers integration]:::svc
    BUS --> NTF[Notifications]:::svc
    BUS --> RM[(Order read model<br/>search, customer history)]:::cache
    C --> RM
    SUP[Support tools]:::client --> OS
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: om-flow -->

### Placing an order

```mermaid
sequenceDiagram
    participant C as Checkout
    participant O as Order service
    participant I as Inventory
    participant P as Payments
    participant D as Orders DB
    C->>O: place order (key)
    O->>D: insert order CREATED and saga steps
    O->>I: reserve lines (order id as key)
    I-->>O: reserved until 12 05
    O->>P: authorise or capture (order id as key)
    P-->>O: captured
    O->>D: status PAID, version 3, outbox OrderPaid
    O-->>C: order confirmed
    Note over D: relay publishes OrderPaid to fulfilment
```

1. The order service creates the order and its saga record in one transaction, keyed by the checkout's idempotency key.
2. It reserves inventory and takes payment, each call carrying the order id as idempotency key.
3. Each state change is a guarded transition (only from allowed states, with a version check) written together with an outbox event.
4. Fulfilment, shipping and notifications react to events and report progress back as events.
5. Failure path: if payment fails, the saga compensates (releases the reservation) and the order moves to PAYMENT_FAILED; if the order service crashes mid-saga, a recovery job resumes incomplete sagas from their stored step.

## 6. Deep dives

### Deep dive 1: the state machine

- Orders and lines have explicit states and allowed transitions. Every update is a conditional write (`WHERE status = 'PAID' AND version = 3`), so duplicate or late events can't move an order backwards.
- Line-level states handle partial shipments, partial cancellations and returns; the order's overall status is derived from its lines.
- Every transition is also appended to an order event table: the timeline support staff see, and an audit log.

### Deep dive 2: orchestration, compensation and idempotency

<!-- anim: tx-saga -->

- A saga coordinates services without a distributed transaction: reserve, pay, fulfil, each with a compensating action (release, refund, cancel shipment).
- Orchestration (the order service drives the steps) keeps the business flow in one place; choreography (services react to each other's events) suits simple flows but is hard to follow as steps grow.
- Every call and every event handler is idempotent, keyed by order id and step, because retries and redeliveries will happen.
- Timeouts are explicit: a payment that hasn't confirmed in 15 minutes triggers a status query, not a blind retry.

### Deep dive 3: reliable events and read models

<!-- anim: outbox -->

- The outbox pattern guarantees that a state change and its event are both recorded or neither is.
- Consumers keep track of processed event ids; events carry the order version so stale ones are ignored.
- Customer order history and support search are read models built from events (CQRS), so heavy queries don't touch the write database.
- Reconciliation jobs compare orders with payments and shipments daily to catch anything that slipped through (paid but never sent to fulfilment, refunded twice).

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Checkout]:::client --> M1[Monolith with one DB transaction across orders, stock, payment]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      C2[Checkout]:::client --> O2[Order service]:::svc --> D2[(Sharded orders DB)]:::db
      O2 --> I2[Inventory]:::svc
      O2 --> P2[Payments]:::svc
      D2 --> B2[[Event bus]]:::queue --> R2[(Read models)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Synchronous chains | Sale-day peaks | Only reserve and pay synchronously; rest via events |
| Hot SKU reservations | Flash sales | Inventory service with in-memory gates (see [flash sale](../arch50/flash-sale.md)) |
| History queries | Customers with many orders | Read model by customer |
| Stuck sagas | Crashes, lost messages | Saga records, recovery job, alerts on age |
| Out-of-order events | Retries and parallel consumers | Versioned transitions, ignore stale events |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Saga with compensations | Two-phase commit across services | Services stay independent and available |
| Orchestrated saga | Pure choreography | Flow is visible and testable in one place |
| Explicit state machine | Free-form status field | Prevents illegal transitions and races |
| Outbox for events | Publish after commit | No lost or phantom events |
| Prices frozen on lines | Read prices from catalogue | Orders must not change after placement |

## 9. Senior signals

- Models the order as a state machine with guarded transitions.
- Uses a saga with explicit compensations and idempotency keys.
- Uses the outbox for reliable events.
- Handles partial shipments and returns at line level.
- Plans reconciliation and stuck-saga recovery.
- Separates the write model from read models.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify lifecycle, splits, returns, guarantees |
| 5 to 10 | Estimate volume; note correctness is the hard part |
| 10 to 15 | API and data model |
| 15 to 23 | State machine |
| 23 to 33 | Saga: steps, compensations, idempotency, timeouts |
| 33 to 40 | Events, outbox, read models |
| 40 to 45 | Failures, reconciliation, trade-offs |

**Common mistakes:** a distributed transaction across services; no idempotency on payment calls; status updates without guards; events published outside the transaction.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Create orders | Plus payment, shipping | Plus cancels, returns, splits, audit |
| Data model | One table | Orders + lines | Lines with states, events, saga steps, frozen prices |
| State | Status field | Enum | Guarded transitions with versions |
| Coordination | 2PC or ignored | Events | Orchestrated saga with compensations |
| Idempotency | Ignored | Mentioned | Keys on every step and handler |
| Events | Publish after save | Queue | Outbox, versioned events, read models |
| Operations | None | Monitoring | Stuck-saga recovery, reconciliation |

## 12. Concepts used

- [Distributed transactions, saga and outbox](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)

## References

- Chris Richardson, "Pattern: Saga". https://microservices.io/patterns/data/saga.html
- Chris Richardson, "Pattern: Transactional outbox". https://microservices.io/patterns/data/transactional-outbox.html
- Garcia-Molina and Salem, "Sagas" (1987). https://www.cs.cornell.edu/andru/cs711/2002fa/reading/sagas.pdf
