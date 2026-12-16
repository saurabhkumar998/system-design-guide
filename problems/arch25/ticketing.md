# Design a ticket booking system

> Tier: Arch 25 · Difficulty: medium · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [idempotency](../../concepts/05-async-events/idempotency.md), [caching](../../concepts/04-performance/caching.md)

**In one line:** build BookMyShow or Ticketmaster: users pick specific seats for movies, concerts or matches, hold them briefly while paying, and no seat is ever sold twice, even when two million fans arrive the second sales open.

<!-- anim: tk-flow -->

## 1. Clarify requirements

**Functional**

- Browse events and venues; see a live seat map with availability.
- Select seats and hold them for a few minutes while paying.
- Pay and receive tickets; cancel and refund within policy.
- For hot events: a fair queue (waiting room) before seat selection.

**Non-functional**

- Never double-book a seat (hard correctness requirement).
- Normal load: 10k bookings per minute across all events. Hot on-sale: 2M users in the first minutes for 50k seats.
- Seat map loads quickly; holds and bookings succeed or fail clearly within a second.
- Fair to users and resistant to bots.

**Out of scope:** dynamic pricing algorithms, venue onboarding, secondary resale market.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Hot on-sale arrivals | 2M users in 5 minutes | About 7k per second arriving, far more refreshes |
| Seats | 50k for the event | Sell-out in minutes |
| Hold requests | Admitted users × a few attempts | Set by the admission rate, e.g. 2k users per minute |
| Seat map reads | Every admitted user polls | Cache with seconds of staleness, push updates |
| Normal bookings | 10k per minute | About 170 per second, easy for one sharded DB |

<!-- anim: tk-rush -->

## 3. API design

```text
GET  /v1/events/{id}                       -> details, sale window
POST /v1/events/{id}/queue                 -> {queue_token, position}   (waiting room)
GET  /v1/queue/{token}                     -> {position, admitted: bool, access_token?}
GET  /v1/events/{id}/seats                 -> seat map with status (cached, few seconds)
POST /v1/events/{id}/holds  {seats: ["A12","A13"]}  Authorization: access_token
     -> 201 {hold_id, expires_at} | 409 {unavailable: ["A13"]}
POST /v1/holds/{hold_id}/checkout  {payment_method}  Idempotency-Key: …
     -> {booking_id, tickets}
DELETE /v1/holds/{hold_id}
```

Holds are all-or-nothing for the seats requested: either the user gets both A12 and A13 or neither.

## 4. Data model

```mermaid
erDiagram
    EVENT {
        bigint event_id PK
        bigint venue_id
        timestamp starts_at
        timestamp sale_opens_at
    }
    SEAT_INVENTORY {
        bigint event_id PK
        string seat_id PK
        string section
        decimal price
        string status "free, held, booked"
        string hold_id
        timestamp hold_expires_at
        int version
    }
    HOLD {
        string hold_id PK
        bigint user_id
        bigint event_id
        string seats
        timestamp expires_at
    }
    BOOKING {
        bigint booking_id PK
        bigint user_id
        bigint event_id
        string seats
        string payment_id
        string idempotency_key "unique"
    }
    EVENT ||--o{ SEAT_INVENTORY : offers
    HOLD ||--o| BOOKING : becomes
```

One row per seat per event in a relational database, sharded by `event_id` (an event's seats stay together so a multi-seat hold is one local transaction). A unique booking per `(event_id, seat_id)` is the final safety net.

## 5. High-level design

```mermaid
flowchart TB
    U[Fans]:::client --> CDN[CDN: event pages, waiting room page]:::cache
    U --> WR[Waiting room service<br/>queue tokens, admission rate]:::svc
    WR --> Q[(Queue state<br/>Redis sorted set)]:::cache
    U --> GW[API gateway<br/>checks access token, bot defence]:::edge
    GW --> SM[Seat map service]:::svc
    SM --> SC[(Seat map cache<br/>pushed updates)]:::cache
    GW --> BK[Booking service]:::svc
    BK --> HD[(Holds in Redis with TTL)]:::cache
    BK --> DB[(Seat inventory + bookings<br/>sharded by event)]:::db
    BK --> PAY[Payment service]:::svc
    DB -.changes.-> SC
    BK -.events.-> BUS[[Tickets, email, analytics]]:::queue
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Hold and book

```mermaid
sequenceDiagram
    participant F as Fan
    participant B as Booking service
    participant D as Seat inventory DB
    participant P as Payments
    F->>B: hold A12 and A13
    B->>D: UPDATE seats SET held WHERE seat IN (A12, A13) AND status free
    D-->>B: 2 rows updated
    B-->>F: hold h-9, expires in 10 min
    F->>B: checkout h-9 with idempotency key
    B->>P: charge
    P-->>B: paid
    B->>D: seats booked where hold id is h-9 and not expired, insert booking
    D-->>B: ok
    B-->>F: tickets
```

1. For hot events, fans enter a waiting room; they are admitted at a controlled rate with a signed, short-lived access token.
2. The seat map is served from a cache refreshed every second or two (and pushed to open pages), so thousands of viewers don't hit the database.
3. A hold is a conditional update of all requested seats from free to held, with an expiry, in one transaction; if any seat is taken, the whole hold fails.
4. Checkout charges with an idempotency key, then converts the hold to a booking only if the hold is still valid.
5. Failure path: expired holds are treated as free (lazily, by the expiry time in the condition) and swept by a background job; a payment that succeeds after the hold expired is refunded automatically.

## 6. Deep dives

### Deep dive 1: preventing double booking

| Approach | How | Notes |
| --- | --- | --- |
| Pessimistic lock | `SELECT … FOR UPDATE` on seat rows | Correct; holds locks during user think time if misused |
| Optimistic, conditional update | `UPDATE … WHERE status = 'free'` or version check | Short transactions; the usual choice |
| Redis hold with `SET NX EX` | Atomic hold in memory with TTL | Very fast; the DB still enforces uniqueness at booking |
| Unique constraint | Unique `(event_id, seat_id)` on bookings | Last line of defence; always add it |

Never hold a database lock while the user is choosing or paying: holds are data with an expiry, not locks.

<!-- anim: isolation-anomalies -->

### Deep dive 2: the on-sale rush

- The waiting room absorbs the spike at the edge (static page from the CDN plus a small queue service), and admits users at the rate booking can handle. This is backpressure applied to humans.
- Fairness: random order for everyone who arrived before the opening time, then first come first served.
- Bot defence: CAPTCHA or proof-of-work at queue entry, one token per verified account, rate limits per account and device.
- Shard by event so one hot event cannot slow every other event; give hot events dedicated capacity.

<!-- anim: shed-sim -->

### Deep dive 3: holds, expiry and payments

- Hold time is a business trade-off: too short and people lose seats mid-payment; too long and inventory looks sold out while it isn't.
- Expiry: check `hold_expires_at > now` in every condition (no reliance on a clean-up job for correctness); sweep periodically to release seats for display.
- Payment and booking are two systems: record payment intent with an idempotency key, and if booking fails after payment succeeds, refund automatically and tell the user.
- General admission (no specific seats) is simpler: a counter per section with a conditional decrement.

<!-- anim: idempotent-retry -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> A1[App]:::svc --> D1[(One SQL DB with seat rows)]:::db
    end
    subgraph X100[100x]
      U2[Users]:::client --> W2[CDN waiting room + admission]:::cache --> A2[Booking services]:::svc
      A2 --> D2[(Sharded by event, holds in Redis)]:::db
      A2 --> M2[(Seat map cache with push)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Origin overload at on-sale | Millions arrive at once | Waiting room with admission rate |
| Seat map reads | Every user refreshes | Cache with short TTL, push updates |
| Contention on best seats | Everyone wants row A | Short transactions, fail fast, suggest alternatives |
| Bots | Scalpers | Verified accounts, CAPTCHA, per-account limits |
| One event's load | Hot event on shared DB | Shard by event, dedicated capacity |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Holds with expiry | Lock seats during payment | No long locks; abandoned holds self-heal |
| Conditional updates | Pessimistic row locks | Short transactions under heavy contention |
| Waiting room | Let everyone hit the API | Protects correctness paths, fairer |
| Slightly stale seat map | Live DB reads | Scale; the hold call is the source of truth |
| Shard by event | Shard by user | Multi-seat holds stay local |

## 9. Senior signals

- Treats double booking as a hard invariant and enforces it in the database.
- Separates hold from booking and handles expiry without relying on a cron job for correctness.
- Designs for the on-sale spike with admission control, not just more servers.
- Covers payment-after-expiry and refunds.
- Mentions fairness and bots.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify reserved seating, hold window, on-sale scale |
| 5 to 10 | Estimate rush and steady-state load |
| 10 to 15 | APIs and data model |
| 15 to 25 | Hold and booking flow with concurrency control |
| 25 to 35 | On-sale rush: waiting room, seat map caching, sharding |
| 35 to 42 | Payments, expiry, refunds |
| 42 to 45 | Bots, fairness, trade-offs |

**Common mistakes:** check-then-update without a condition; locking seats while the user pays; no plan for the rush; relying on a clean-up job for correctness.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Book seats | Plus holds | Plus rush, fairness, invariant |
| Estimation | None | Bookings | Rush arrivals vs admission rate |
| Concurrency control | Ignored | Locks | Conditional updates, unique constraint |
| Holds | Ignored | Holds | Expiry in conditions, sweeping, multi-seat atomic |
| Rush handling | More servers | Rate limits | Waiting room with admission and tokens |
| Payments | Ignored | Charge | Idempotency, payment after expiry, refunds |
| Read scaling | Ignored | Cache | Seat map cache with push, sharding by event |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Caching](../../concepts/04-performance/caching.md)

## References

- Cloudflare, "Cloudflare Waiting Room". https://blog.cloudflare.com/cloudflare-waiting-room/
- PostgreSQL documentation, "Explicit Locking" (row-level locks). https://www.postgresql.org/docs/current/explicit-locking.html
- Redis documentation, "SET" with NX and EX options. https://redis.io/docs/latest/commands/set/
