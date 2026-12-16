# Design an inventory management system

> Tier: Arch 75 · Difficulty: medium to hard · Concepts: [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [caching](../../concepts/04-performance/caching.md), [idempotency](../../concepts/05-async-events/idempotency.md)

**In one line:** know how many of each product are in each warehouse and store, show shoppers an accurate "in stock", hold units while they pay, and never sell what isn't there, across many sales channels at once.

<!-- anim: inv-holds -->

## 1. Clarify requirements

**Functional**

- Track stock per SKU per location (warehouses, stores), with states: on hand, reserved, damaged, in transit.
- Record movements: receipts, picks, transfers, adjustments, returns.
- Availability for sales channels (website, app, marketplaces, stores) per region.
- Reservations (holds) during checkout with expiry; allocation of orders to locations.
- Low-stock alerts and replenishment signals.

**Non-functional**

- 10M SKUs × 500 locations; 50K availability reads per second; 5K reservations per second at peak.
- Never oversell beyond a small configured tolerance; never lose a movement.
- Availability shown to shoppers within seconds of changes.
- Auditable history of every movement.

**Out of scope:** warehouse robotics and picking routes, purchasing and supplier management, pricing.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Stock records | 10M SKUs × 50 locations each on average | 500M rows (most SKUs aren't everywhere) |
| Movements | 50M a day | About 600 per second, peaks 3x |
| Reservations | Peaks of 5K per second, concentrated on hot SKUs | Hot rows need special handling |
| Availability reads | Product pages, search, carts | 50K per second, cached |
| Marketplace updates | Thousands of SKUs changing per minute | Rate-limited external APIs |

<!-- anim: est-calc -->

## 3. API design

```text
POST /movements       Idempotency-Key  {sku, location, type: receipt | pick | adjust | transfer_out, qty, ref}
GET  /availability?sku=SKU-88&region=west          -> {available: 37, as_of}
POST /reservations    Idempotency-Key  {order_id, lines: [{sku, qty}], region, ttl_s: 900}
     -> 201 {reservation_id, allocations: [{sku, location, qty}], expires_at}  | 409 insufficient
POST /reservations/{id}/commit       (order paid → convert hold to allocation)
POST /reservations/{id}/release
```

## 4. Data model

```mermaid
erDiagram
    STOCK {
        string sku PK
        string location PK
        int on_hand
        int reserved
        int safety_buffer
        bigint version
    }
    MOVEMENT {
        bigint movement_id PK
        string idempotency_key UK
        string sku
        string location
        string type
        int qty "signed"
        string ref "PO, order, count"
        timestamp at
    }
    RESERVATION {
        string reservation_id PK
        string order_id
        string status "held, committed, released, expired"
        timestamp expires_at
    }
    RESERVATION_LINE {
        string reservation_id FK
        string sku
        string location
        int qty
    }
    STOCK ||--o{ MOVEMENT : "changed by"
    RESERVATION ||--o{ RESERVATION_LINE : holds
```

`available = on_hand − reserved − safety_buffer`. On-hand changes only through movements; reserved changes only through reservations.

## 5. High-level design

```mermaid
flowchart TB
    WMS[Warehouse and store systems]:::edge --> MV[Movement ingestion<br/>idempotent]:::svc
    MV --> DB[(Inventory DB<br/>sharded by SKU)]:::db
    OMS[Order service]:::client --> RS[Reservation service<br/>atomic check and hold]:::svc
    RS --> DB
    RS --> HOT[(Hot SKU counters in Redis)]:::cache
    DB --> CDC[[Change events]]:::queue
    CDC --> AV[Availability calculator<br/>per SKU per region]:::svc
    AV --> AC[(Availability cache)]:::cache
    AC --> WEB[Website and apps]:::client
    AV --> MKT[Marketplace sync<br/>rate limited]:::svc
    EXP[Expiry sweeper]:::svc --> RS
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: inv-flow -->

### Reserving the last units

```mermaid
sequenceDiagram
    participant O as Order service
    participant R as Reservation service
    participant D as Inventory DB
    participant A as Availability
    O->>R: reserve 2 x SKU-88, region west (key order 501)
    R->>D: UPDATE stock SET reserved = reserved + 2 WHERE on_hand - reserved - buffer >= 2
    D-->>R: 1 row updated (Pune DC)
    R->>D: insert reservation, expires in 15 min
    R-->>O: held at Pune DC
    D-)A: change event
    A->>A: west availability 37 to 35
```

1. Warehouses and stores send movements; each is applied idempotently and updates on-hand in the same transaction.
2. Reservations use a conditional update that checks availability and increments reserved atomically, choosing a location by allocation rules (nearest, cheapest to ship, split if needed).
3. Committing a reservation (order paid) converts it to an allocation for picking; releasing or expiry returns the units.
4. Change events update availability per region, which product pages read from a cache and marketplaces receive through their APIs.
5. Failure path: reservation calls are idempotent per order; if a commit or release is lost, the expiry sweeper releases stale holds; periodic counts correct drift between system and shelf.

## 6. Deep dives

### Deep dive 1: preventing oversell

<!-- anim: isolation-anomalies -->

- The check and the hold must be one atomic step: a conditional `UPDATE ... WHERE available >= qty` (or a row lock) on the SKU-location row. Read-then-write in two steps oversells under concurrency.
- Hot SKUs (a new phone) turn one row into a bottleneck. Options: split stock into several buckets (sub-rows) and pick one at random; or move the hot SKU's counter into Redis with an atomic script and reconcile with the database (see [flash sale](../arch50/flash-sale.md)).
- Safety buffers absorb small errors and channel delays, especially for marketplaces that update slowly.

### Deep dive 2: reservations and expiry

- Holds have a time limit (for example 15 minutes during checkout). Expired holds are released by a sweeper; a delayed-queue message per hold is an alternative.
- Committing must be idempotent and must not commit an already-expired hold; if it does expire before payment confirms, re-reserve or backorder.
- Allocation chooses locations: closest to the customer, fewest splits, lowest cost; this is a separate decision from "is there enough in the region".

### Deep dive 3: ledger of movements and reconciliation

<!-- anim: es-replay -->

- Movements are an append-only ledger; on-hand is a derived (cached) number that can be rebuilt by replaying movements, which is the audit trail.
- Physical counts (cycle counts) are the truth: differences become adjustment movements with reasons.
- Channel sync is eventually consistent: marketplaces see changes after seconds or minutes, so they get bigger buffers and lower caps on hot items.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      W1[Website]:::client --> D1[(stock table: UPDATE qty)]:::db
    end
    subgraph X100[100x]
      W2[Channels]:::client --> AC2[(Availability cache)]:::cache
      O2[Orders]:::client --> R2[Reservation service]:::svc --> D2[(Sharded stock + movements)]:::db
      R2 --> H2[(Hot SKU buckets in Redis)]:::cache
      D2 --> E2[[Change events]]:::queue --> AC2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Availability reads | Every product page | Cache per SKU per region, updated from events |
| Hot SKU row | Launches, sales | Bucketed counters or in-memory gate |
| Stale channel stock | Slow marketplace APIs | Buffers, caps, prioritised updates for low-stock SKUs |
| Lost commits or releases | Crashes | Expiring holds and sweeper |
| Drift from reality | Theft, damage, errors | Cycle counts and adjustment movements |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Conditional atomic reservation | Read, check, write | No oversell under concurrency |
| Holds with expiry | Decrement stock only on payment | Shoppers don't lose items mid-checkout, yet stock returns if abandoned |
| Movements ledger | Overwrite quantities | Audit, rebuild, explain differences |
| Cached availability | Compute per request | Read volume |
| Safety buffers | Sell to zero everywhere | Delays and count errors are real |

## 9. Senior signals

- Separates on hand, reserved and available.
- Makes check-and-hold atomic and handles hot SKUs.
- Uses expiring reservations with an idempotent commit.
- Keeps a movement ledger and reconciles with physical counts.
- Treats multi-channel availability as eventually consistent with buffers.
- Separates allocation (which location) from availability.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify locations, channels, oversell tolerance |
| 5 to 10 | Estimate SKUs, reads, reservations |
| 10 to 15 | API and data model |
| 15 to 25 | Reservation path and oversell prevention |
| 25 to 32 | Availability calculation and channels |
| 32 to 40 | Movements ledger, counts, reconciliation |
| 40 to 45 | Hot SKUs, failures, trade-offs |

**Common mistakes:** one quantity column updated by everyone; check-then-decrement races; no expiry on holds; showing marketplaces the full stock with no buffer.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Track stock | Plus reservations | Plus locations, channels, audit |
| Data model | Quantity column | On hand + reserved | Plus movements ledger, reservations, buffers |
| Oversell | Ignored | Locks | Atomic conditional update, hot SKU strategy |
| Reservations | None | Holds | Expiry, idempotent commit, sweeper |
| Availability | Query DB | Cache | Event-driven per region, channel sync |
| Accuracy | Ignored | Adjustments | Ledger, cycle counts, reconciliation |
| Allocation | Ignored | Any location | Rules for nearest, splits, cost |

## 12. Concepts used

- [Isolation levels and MVCC](../../concepts/02-databases/isolation-mvcc.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)

## References

- PostgreSQL documentation, "UPDATE" and row-level locking. https://www.postgresql.org/docs/current/explicit-locking.html
- Shopify Engineering, "Surviving Flashes of High-Write Traffic Using Scriptable Load Balancers". https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-i
- Martin Fowler, "Event Sourcing". https://martinfowler.com/eaaDev/EventSourcing.html
