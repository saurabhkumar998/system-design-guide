# Design a hotel booking system

> Tier: More problems · Difficulty: medium · Concepts: [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md), [idempotency](../../concepts/05-async-events/idempotency.md), [distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md), [caching](../../concepts/04-performance/caching.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md)

**In one line:** let guests search hotels by place, dates and guests, see prices and availability, and book a room type for a range of nights without ever selling a night the hotel cannot honour (beyond a deliberate overbooking margin).

<!-- anim: hb-inv -->

## 1. Clarify requirements

**Functional**

- Search by destination, dates, guests, filters (price, stars, amenities); sort by relevance or price.
- Hotel page with room types, rates (refundable or not, breakfast), photos and reviews.
- Book a room type for check-in to check-out; modify and cancel by policy.
- Hotels (or their property management systems) update rates and inventory; the same rooms are also sold on other sites.

**Non-functional**

- Search: high read volume (100x bookings), under 300 ms, may be slightly stale.
- Booking: strongly consistent per room type per night; no double sales past the limit.
- Payments and confirmations exactly once from the guest's point of view.
- Highly available search; booking may degrade gracefully per hotel.

**Out of scope:** assigning a specific room number (the hotel does that at check-in), loyalty programs.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Hotels | 1M properties × 5 room types | 5M room types |
| Inventory rows | 5M × 365 nights | About 1.8B rows (small each) |
| Searches | 50K per second at peak | Served from a search index and cached availability |
| Bookings | 50 per second average, 500 at peak | Easily handled by a sharded SQL store |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/search?dest=goa&checkin=2027-03-12&checkout=2027-03-14&guests=2&sort=price
GET  /v1/hotels/{id}/rates?checkin=...&checkout=...&guests=2
POST /v1/holds  {hotel_id, room_type_id, rate_plan_id, checkin, checkout, guests}  (Idempotency-Key)  -> {hold_id, expires_at, total}
POST /v1/bookings  {hold_id, payment_method, guest}  -> {booking_id, confirmation}
POST /v1/bookings/{id}/cancel
Partner side: PUT /v1/partner/inventory  {room_type_id, nights: [{date, total, rate}]}
```

## 4. Data model

```mermaid
erDiagram
    HOTEL {
        string hotel_id PK
        string name
        float lat
        float lng
        int stars
    }
    ROOM_TYPE {
        string room_type_id PK
        string hotel_id FK
        int max_guests
    }
    INVENTORY_NIGHT {
        string room_type_id PK
        date night PK
        int total
        int sold
        int held
        int overbook_limit
    }
    RATE {
        string rate_plan_id PK
        string room_type_id FK
        date night
        int price_minor
        string policy
    }
    BOOKING {
        string booking_id PK
        string hold_id
        string room_type_id FK
        date checkin
        date checkout
        string state "held, confirmed, cancelled"
        int total_minor
    }
    HOTEL ||--o{ ROOM_TYPE : has
    ROOM_TYPE ||--o{ INVENTORY_NIGHT : counts
    ROOM_TYPE ||--o{ RATE : prices
    ROOM_TYPE ||--o{ BOOKING : sold
```

## 5. High-level design

```mermaid
flowchart TB
    U[Guest apps]:::client --> GW[API gateway]:::edge
    GW --> SR[Search service]:::svc --> IDX[(Search index: hotels, geo, filters)]:::db
    SR --> AV[(Availability and price cache)]:::cache
    GW --> BK[Booking service]:::svc --> INV[(Inventory and bookings DB<br/>sharded by hotel)]:::db
    BK --> PAY[Payments]:::svc
    INV --> CDC[[Change events]]:::queue --> AV
    CDC --> CM[Channel manager: other sites, hotel systems]:::svc
    PMS[Hotel systems]:::client --> CM --> INV
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: hb-flow -->

### Booking a stay

```mermaid
sequenceDiagram
    participant G as Guest
    participant B as Booking service
    participant I as Inventory DB
    participant P as Payments
    G->>B: hold room type for 12 and 13 March
    B->>I: one transaction, increment held for both nights if under limit
    I-->>B: ok, hold expires in 10 minutes
    G->>B: book with hold id
    B->>P: authorize total
    P-->>B: authorized
    B->>I: hold to confirmed
    B-->>G: confirmation number
```

1. Search uses an index (geo, text, filters) plus a cache of availability and lowest price per hotel per date range; results can lag by a minute.
2. Opening a hotel recomputes rates and availability from the source of truth for the exact dates.
3. A hold increments the counters for every night of the stay in one transaction, with the guard `sold + held < limit` on each row. All rows for one hotel live on one shard, so this is a local transaction.
4. Payment is authorized while the hold is valid; the booking is confirmed and the hold converts to sold.
5. Change events update the search cache and tell other channels.
6. Failure path: if payment fails or the guest leaves, the hold is released; a sweeper releases expired holds so inventory never leaks.

## 6. Deep dives

### Deep dive 1: never oversell a night

- Model inventory as counters per room type per night, not as rows per physical room.
- Conditional update (`UPDATE ... SET held = held + 1 WHERE sold + held < limit`) is atomic per row; wrap all nights in one transaction so a stay is all or nothing.
- Lock rows in a fixed order (by date) to avoid deadlocks between overlapping stays.
- Overbooking is a business setting per night (for example 5%), based on no-show history; the system enforces the limit, not physical rooms.

<!-- anim: isolation-anomalies -->

### Deep dive 2: holds, payment and idempotency

- The guest's retries carry an idempotency key, so a double click does not create two holds.
- Hold → authorize → confirm is a short saga; compensation releases the hold and voids the authorization.
- Pay-at-hotel rates skip authorization but still confirm the inventory.

<!-- anim: idempotent-retry -->

### Deep dive 3: fast search over availability

- Precompute per hotel per night availability and lowest rate into a cache keyed by hotel and date.
- Search first filters hotels by place and attributes, then checks availability for the date range from the cache (all nights must be available).
- Accept staleness in search; always re-check at hold time and show "sold out" gracefully.

<!-- anim: cache-stampede -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> D1[(One SQL DB)]:::db
    end
    subgraph X100[100x]
      S2[Search tier]:::svc --> C2[(Availability cache)]:::cache
      B2[Booking tier]:::svc --> D2[(Inventory sharded by hotel)]:::db
      D2 --> Q2[[CDC]]:::queue --> C2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Search load on the booking DB | Search traffic grows | Separate search index and availability cache |
| Hot hotel during an event | Many holds on the same nights | Short transactions, row locks in date order, queue per hotel if needed |
| Stale availability | Other channels sell rooms | Channel manager pushes changes; re-check at hold |
| Leaked holds | Crashes mid-flow | Expiry timestamps and a sweeper |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Counters per night | Row per physical room | Hotels assign rooms later; counters are simpler and faster |
| Shard by hotel | Shard by date | Stays span nights; keep one stay in one shard |
| Stale search, strict hold | Strict everywhere | Search is 100x more traffic |

## 9. Senior signals

- Models inventory as room type × night and books all nights atomically.
- Uses holds with expiry and a saga with payments.
- Separates search (cached, stale) from booking (source of truth).
- Mentions overbooking as a configurable limit and channel sync.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify search versus booking, cancellation, other channels |
| 5 to 10 | Estimate |
| 10 to 15 | API and data model (inventory per night) |
| 15 to 25 | Booking flow with holds and atomic updates |
| 25 to 35 | Search and availability cache |
| 35 to 45 | Payments, failure handling, scaling, trade-offs |

**Common mistakes:** checking availability then writing in a separate step; one row per physical room; querying the booking DB for every search; forgetting multi-night stays are all or nothing.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Book a room | Plus search | Plus channels, cancellation, overbooking |
| Inventory model | Rooms table | Per night | Per room type per night with limits |
| Concurrency | Check then write | Locks | Conditional updates, all nights in one transaction |
| Holds | None | Hold | Hold with expiry, sweeper, idempotency |
| Search | DB query | Cache | Index plus availability cache, re-check at hold |
| Payments | Ignored | Charge | Saga with compensation |
| Scale | Ignored | Replicas | Shard by hotel, CDC to caches and channels |

## 12. Concepts used

- [Isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Distributed transactions and sagas](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)

## References

- PostgreSQL documentation, "Explicit Locking". https://www.postgresql.org/docs/current/explicit-locking.html
