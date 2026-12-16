# Design a flash sale system

> Tier: Arch 50 · Difficulty: hard · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [CDN](../../concepts/04-performance/cdn.md), [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md)

**In one line:** sell a limited stock (10,000 phones at a special price) to millions of people who all click "Buy" at 12:00:00, without crashing, overselling, or letting bots take everything.

<!-- anim: flash-funnel -->

## 1. Clarify requirements

**Functional**

- A sale page with a countdown; at start time, "Buy" becomes active.
- Each verified user may buy at most one unit; stock is limited and must not oversell.
- Winners complete checkout and payment within a short window; unpaid units return to stock.
- Users see a clear result quickly: "you got one, pay within 10 minutes" or "sold out".

**Non-functional**

- 5M users in the first minute; requests peak at hundreds of thousands per second.
- Zero overselling; at most a tiny amount of underselling, recovered by returning unpaid units.
- The rest of the shop must stay up during the sale.
- Fairness and bot resistance.

**Out of scope:** the normal catalogue and checkout (see [e-commerce](../arch25/e-commerce.md)), pricing decisions.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Users | 5M in the first minute, plus refreshes | Several hundred thousand requests per second at 12:00 |
| Stock | 10,000 units | Sells out in seconds |
| Winning orders | 10,000 | Order writes can be spread over a minute or more |
| Losers | Millions | Must be told "sold out" cheaply, from memory or the CDN |
| Database budget | A few thousand writes per second | Must be shielded from the crowd |

<!-- anim: ec-stock -->

The design goal is a funnel: millions in, ten thousand orders out, with each layer cheaper than the one behind it.

## 3. API design

```text
GET  /sale/{id}                    static page from CDN (countdown, product)
GET  /sale/{id}/status             {state: upcoming | live | sold_out, stock_hint}   (cached 1 s at the edge)
POST /sale/{id}/attempt            {captcha_token}  Authorization: user  Idempotency-Key
     -> 202 {attempt_id}                      (queued)  | 409 sold_out | 429
GET  /sale/{id}/attempt/{attempt_id} -> {result: won (reservation_id, pay_by) | lost | pending}
POST /checkout {reservation_id, payment}
```

The attempt is asynchronous: accept quickly, decide in memory, write the order later.

## 4. Data model

```mermaid
erDiagram
    SALE {
        string sale_id PK
        string sku
        int total_units
        timestamp starts_at
        string state
    }
    STOCK_COUNTER {
        string sale_id PK "in Redis: DECR"
        int remaining
    }
    RESERVATION {
        string reservation_id PK
        string sale_id
        bigint user_id "unique per sale"
        timestamp pay_by
        string status "reserved, paid, expired"
    }
    ORDERS {
        bigint order_id PK
        string reservation_id "unique"
        bigint user_id
        string payment_status
    }
    SALE ||--o{ RESERVATION : grants
    RESERVATION ||--o| ORDERS : becomes
```

## 5. High-level design

```mermaid
flowchart TB
    U[Millions of users]:::client --> CDN[CDN: sale page, countdown, status]:::cache
    U --> WAF[WAF, bot defence, rate limits]:::edge
    WAF --> SG[Sale gateway<br/>stateless, auth, one attempt per user]:::svc
    SG --> RC[(Redis: stock counter + user set<br/>atomic Lua script)]:::cache
    SG --> Q[[Winners queue]]:::queue
    Q --> OW[Order writers<br/>steady rate]:::svc
    OW --> DB[(Orders DB + reservations)]:::db
    OW --> NT[Notify winner: pay within 10 min]:::svc
    EX[Expiry job]:::svc --> DB
    EX -->|return unpaid units| RC
    SHOP[Rest of the shop]:::svc -.isolated capacity.-> DB2[(Main DB)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### An attempt

```mermaid
sequenceDiagram
    participant U as User
    participant G as Sale gateway
    participant R as Redis
    participant Q as Winners queue
    participant W as Order writer
    participant D as Orders DB
    U->>G: attempt (captcha, idempotency key)
    G->>R: Lua: if user not in set and remaining above 0 then DECR and add user
    alt won
        R-->>G: won, remaining 4,211
        G->>Q: winner user 42
        G-->>U: 202 pending
        Q->>W: winner
        W->>D: insert reservation (unique user per sale)
        W-->>U: won, pay within 10 minutes
    else sold out or already tried
        R-->>G: no
        G-->>U: sold out
    end
```

1. Before the sale, the page, countdown and product details are pushed to the CDN; stock is loaded into Redis.
2. At start, attempts pass bot checks and rate limits, then reach stateless sale gateways.
3. A single atomic script in Redis checks "user hasn't won yet" and "stock left", decrements and records the user. This is the only contended step and it runs in memory.
4. Winners go onto a queue; order writers create reservations in the database at a steady rate and notify winners; losers get "sold out" immediately and the CDN status flips to sold out.
5. Failure path: unpaid reservations expire and return units to the counter (a second, smaller wave); if Redis fails over, the database's unique constraints and a reconciliation of counter vs reservations prevent overselling.

## 6. Deep dives

### Deep dive 1: never oversell, never fall over

<!-- anim: redis-lock -->

- The stock decision is made in one place, atomically: a Lua script on one Redis shard per sale (or the stock split into several buckets on several shards for more throughput).
- The database is the final guard: unique `(sale_id, user_id)` and a count check when writing reservations.
- Redis with async replication can lose recent decrements on failover; that risks *underselling* (users told they won but the counter forgot), not overselling, if the database enforces the cap. Reconcile after the sale.

### Deep dive 2: shaping the crowd

<!-- anim: shed-sim -->

- Push everything static to the CDN; even "sold out" status is cached for a second at the edge.
- Admit traffic in layers: WAF and bot checks, per-user and per-IP rate limits, a virtual waiting room if needed, then the gateway.
- Shed load early and explicitly (429 with retry-after or "sold out") instead of letting queues build up inside.
- Isolate: separate gateways, caches and database capacity for the sale so the rest of the shop is unaffected.

<!-- anim: rl-algos -->

### Deep dive 3: fairness and bots

- Require login and a verified phone or payment method before the sale; one attempt per account.
- CAPTCHA or proof-of-work at attempt time; device fingerprinting; block known bad IP ranges.
- Randomised admission among everyone who arrived in the first second (rather than pure first-come) reduces the advantage of bots with lower latency.
- Prevent resale abuse with limits per address and payment instrument.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> A1[App servers]:::svc --> D1[(UPDATE stock in DB)]:::db
    end
    subgraph X100[100x]
      U2[Users]:::client --> C2[CDN + WAF + rate limits]:::cache --> G2[Sale gateways]:::svc
      G2 --> R2[(Redis stock gate)]:::cache
      G2 --> Q2[[Winners queue]]:::queue --> D2[(DB at steady rate)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Origin servers | Page refresh storm | CDN for page and status |
| Hot stock row | Thousands of updates per second | In-memory atomic gate |
| Single Redis key | Extreme rates | Split stock into buckets across shards |
| Order DB | Burst of winners | Queue and steady writers |
| Rest of the shop | Shared infrastructure | Isolated capacity |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| In-memory gate + DB constraint | DB row lock per attempt | Throughput; DB still guarantees correctness |
| Async order creation | Synchronous checkout | Absorbs the burst |
| Possible slight undersell | Risk of oversell | Overselling breaks promises; unsold units go in a second wave |
| Reservations with expiry | Immediate payment required | Payment flows are slow; units come back if unpaid |
| Randomised admission at start | Strict first-come | Fairer against bots |

## 9. Senior signals

- Frames the design as a funnel with numbers at each layer.
- Moves the contended decision into memory with an atomic script, backed by DB constraints.
- Uses queues to turn a spike into a steady stream.
- Isolates sale infrastructure from the main shop.
- Addresses bots and fairness explicitly.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify stock, users, limits, fairness |
| 5 to 10 | Estimate peak traffic vs stock vs DB budget |
| 10 to 15 | API: async attempt and result |
| 15 to 25 | Funnel architecture: CDN, WAF, gateway, Redis, queue, DB |
| 25 to 33 | Oversell prevention and failure cases |
| 33 to 40 | Load shedding, isolation, bots |
| 40 to 45 | Unpaid units, reconciliation, trade-offs |

**Common mistakes:** `UPDATE stock` in the database for every click; check-then-decrement races; synchronous order creation; serving the sale page from origin.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Sell items | Plus limits | Plus fairness, no oversell, isolation |
| Estimation | None | Peak traffic | Funnel numbers per layer |
| Traffic shaping | None | Rate limits | CDN, WAF, waiting room, shedding |
| Stock correctness | DB update | Locks | Atomic in-memory gate + DB constraint |
| Order creation | Synchronous | Async | Queue with steady writers, reservations |
| Failures | Ignored | Retries | Redis failover, reconciliation, expiries |
| Fairness | Ignored | Captcha | Accounts, limits, randomised admission |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Backpressure and load shedding](../../concepts/06-transactions-resilience/backpressure.md)
- [CDN](../../concepts/04-performance/cdn.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)

## References

- Alibaba Cloud, "Flash sale (seckill) system architecture" overview. https://www.alibabacloud.com/blog/system-stability-assurance-for-large-scale-flash-sales_596968
- Redis documentation, "Scripting with Lua". https://redis.io/docs/latest/develop/interact/programmability/eval-intro/
- Cloudflare, "Cloudflare Waiting Room". https://blog.cloudflare.com/cloudflare-waiting-room/
