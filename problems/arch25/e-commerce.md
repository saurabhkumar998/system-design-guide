# Design an e-commerce platform

> Tier: Arch 25 · Difficulty: medium · Concepts: [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md), [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md), [caching](../../concepts/04-performance/caching.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [idempotency](../../concepts/05-async-events/idempotency.md)

**In one line:** build an Amazon- or Flipkart-style store: browse and search a huge catalogue, keep a cart, check out reliably without overselling, and survive flash-sale traffic.

<!-- anim: ec-checkout -->

## 1. Clarify requirements

**Functional**

- Catalogue: products, variants, prices, images; browse by category; search with filters.
- Cart: add, remove, persist across devices.
- Checkout: address, payment, order creation; inventory reserved and never oversold.
- Orders: status tracking, cancellation, returns; notifications.

**Non-functional**

- 100M daily users; 50k product page views per second at peak; 2k orders per second normally, 20× in a flash sale.
- Browsing: fast (p99 under 200 ms) and highly available, can be slightly stale.
- Checkout and inventory: correct above all (no double charge, no oversell).

**Out of scope:** seller onboarding, recommendations (see that problem), warehouse management details, fraud models.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Product page views | 100M × 20 views ÷ 86,400, peak × 2.5 | About 60k per second |
| Catalogue | 500M SKUs × 5 KB | 2.5 TB, plus images on a CDN |
| Orders | 5M per day normal | About 60 per second average, 2k peak, 40k in a flash sale |
| Read to write ratio | Views : orders | About 1,000 : 1 |
| Inventory updates | One per order item, hot items concentrated | A few rows get thousands of writes per second |

<!-- anim: ec-stock -->

## 3. API design

```text
GET  /v1/products/{id}                          -> product, price, stock status (cached)
GET  /v1/search?q=shoes&brand=…&sort=price&cursor=…
POST /v1/cart/items           {sku, qty}
GET  /v1/cart
POST /v1/checkout             {cart_version, address_id, payment_method}
     Idempotency-Key: …       -> 202 {order_id, status: PENDING}
GET  /v1/orders/{id}          -> status timeline
POST /v1/orders/{id}/cancel
```

Checkout returns quickly with a pending order; the client polls or receives a push when it is confirmed.

## 4. Data model

```mermaid
erDiagram
    PRODUCT {
        bigint product_id PK
        string title
        json attributes
        string category
    }
    SKU {
        string sku PK
        bigint product_id FK
        json variant "size, colour"
        decimal price
    }
    INVENTORY {
        string sku PK
        string warehouse_id PK
        int available
        int reserved
        int version
    }
    CART {
        bigint user_id PK
        json items
        int version
    }
    ORDERS {
        bigint order_id PK
        bigint user_id
        string status "pending, confirmed, shipped, cancelled"
        decimal total
        string idempotency_key "unique"
    }
    ORDER_ITEM {
        bigint order_id PK
        string sku PK
        int qty
        decimal unit_price
    }
    PRODUCT ||--o{ SKU : has
    SKU ||--o{ INVENTORY : stocked_as
    ORDERS ||--o{ ORDER_ITEM : contains
```

Each service owns its data: catalogue in a document store plus a search index, carts in a key-value store, inventory and orders in a relational database (transactions matter there), sharded by SKU and by user respectively.

## 5. High-level design

```mermaid
flowchart TB
    U[Web and app]:::client --> CDN[CDN: images, static, cached pages]:::cache
    U --> GW[API gateway]:::edge
    GW --> CAT[Catalogue service]:::svc
    GW --> SR[Search service]:::svc
    GW --> CRT[Cart service]:::svc
    GW --> ORD[Order service<br/>checkout saga]:::svc
    CAT --> CDB[(Catalogue DB)]:::db
    CAT --> CC[(Product cache)]:::cache
    SR --> IDX[(Search index)]:::db
    CDB -.CDC.-> IDX
    CRT --> KV[(Cart store)]:::db
    ORD --> ODB[(Orders DB + outbox)]:::db
    ORD --> INV[Inventory service]:::svc --> IDB[(Inventory DB)]:::db
    ORD --> PAY[Payment service]:::svc
    ODB -.events.-> BUS[[Event bus]]:::queue
    BUS --> SHP[Shipping, email, analytics]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Checkout

```mermaid
sequenceDiagram
    participant C as Client
    participant O as Order service
    participant I as Inventory
    participant P as Payments
    participant B as Event bus
    C->>O: checkout with idempotency key
    O->>O: create order PENDING, recheck prices
    O->>I: reserve items (conditional decrement)
    I-->>O: reserved, expires in 15 min
    O->>P: authorize total
    P-->>O: authorized
    O->>O: order CONFIRMED and outbox event in one transaction
    O-->>C: confirmed
    O--)B: OrderConfirmed
```

1. Browsing is served from CDN and caches; product data is denormalised for fast pages; search is a separate index fed by change-data-capture.
2. The cart is stored per user (merged with an anonymous cart at login).
3. Checkout runs as a saga: create order, reserve stock, authorise payment, confirm, publish an event.
4. Downstream services (shipping, emails, analytics) react to events asynchronously.
5. Failure path: if payment fails, the reservation is released (compensation); if the client retries, the idempotency key returns the same order; reservations that are never confirmed expire on their own.

## 6. Deep dives

### Deep dive 1: inventory without overselling

- **Atomic conditional update:** `UPDATE inventory SET available = available - 2, reserved = reserved + 2 WHERE sku = ? AND available >= 2`; check rows affected. No read-then-write race.
- **Reservations with expiry** separate "in someone's checkout" from "sold", so abandoned checkouts return stock.
- **Flash sales:** the hot row becomes the bottleneck. Gate entry with an in-memory counter (Redis `DECR`) and a queue; split one SKU's stock across several rows ("buckets") and pick one at random; or pre-allocate stock to a sale service.
- Show stock status on product pages from a cache ("in stock", "few left") and only check precisely at checkout.

<!-- anim: redis-lock -->

### Deep dive 2: checkout consistency

<!-- anim: tx-saga -->

- Each service has its own database, so a single ACID transaction across them isn't available. A saga with compensations replaces it; an orchestrator (the order service) keeps the state machine.
- The transactional **outbox** guarantees the "order confirmed" event is published if and only if the order row commits.
- Idempotency keys on checkout and on every saga step make retries safe.
- Prices are rechecked at checkout; the order stores the price paid, never a reference to the current price.

<!-- anim: outbox -->

### Deep dive 3: fast, available browsing

- Product pages: CDN for images; a product cache with a few minutes' TTL; invalidate on price changes via events.
- Search: an inverted index with facets (brand, size, price ranges), fed by CDC from the catalogue; ranking mixes relevance, sales and availability.
- Degrade gracefully: if recommendations or reviews are slow, render the page without them (timeouts and fallbacks per widget).
- Separate the browse path from the checkout path so a traffic spike on browsing cannot starve checkout.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      W1[Monolith]:::svc --> D1[(One Postgres)]:::db
    end
    subgraph X100[100x]
      E2[CDN + gateway]:::edge --> S2[Services: catalogue, search, cart, order, inventory]:::svc
      S2 --> D2[(Per-service stores, sharded)]:::db
      S2 --> Q2[[Event bus]]:::queue
      F2[Flash-sale gate: Redis counter + queue]:::cache --> S2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Hot inventory row | Flash sale | Redis gate, stock buckets, queueing |
| Catalogue reads | Big sale traffic | CDN, caches, read replicas |
| Search freshness | Price and stock changes | CDC to index, partial updates |
| Checkout dependencies | Payment provider slow | Timeouts, async confirmation, circuit breakers |
| Monolith deploys | Many teams | Split by domain, own data per service |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Saga with compensation | Two-phase commit across services | Availability, no global locks |
| Reserve then confirm | Decrement at "add to cart" | Carts are often abandoned |
| Cached, slightly stale browsing | Strongly consistent pages | Speed; correctness enforced at checkout |
| Search index via CDC | Query the catalogue DB | Full-text and facets, isolates load |
| Async order confirmation | Synchronous everything | Absorbs spikes; payment latency hidden |

## 9. Senior signals

- Separates the read-heavy browse path from the correctness-critical checkout path.
- Prevents oversell with atomic conditional updates and reservations, and has a flash-sale plan.
- Uses a saga with compensations, idempotency keys and the outbox pattern.
- Stores prices on the order and rechecks at checkout.
- Plans graceful degradation of non-critical widgets.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify scope: browse, cart, checkout, orders; scale |
| 5 to 10 | Estimate reads, orders, flash-sale peak |
| 10 to 15 | APIs and service boundaries |
| 15 to 22 | Browse path: caches, CDN, search |
| 22 to 35 | Checkout: inventory, saga, payments, outbox, idempotency |
| 35 to 42 | Flash sale |
| 42 to 45 | Trade-offs and failure modes |

**Common mistakes:** read-then-write stock updates; one giant transaction across services; reserving stock in the cart; no idempotency on "Place order".

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Buy things | Plus search and cart | Plus correctness vs availability split |
| Estimation | None | Page views | Plus orders and flash-sale peak |
| Service design | Monolith only | Services named | Data ownership, events, gateway |
| Inventory | Ignored | Locks | Conditional update, reservations, hot-row plan |
| Checkout | Single call | Transaction | Saga, compensation, outbox, idempotency |
| Browse performance | Ignored | Cache | CDN, caches, search via CDC, degradation |
| Failure handling | Ignored | Retries | Timeouts, fallbacks, expiring reservations |

## 12. Concepts used

- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)
- [Distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)

## References

- Richardson, "Pattern: Saga" and "Pattern: Transactional outbox". https://microservices.io/patterns/data/saga.html
- Garcia-Molina and Salem, "Sagas", SIGMOD 1987. https://dl.acm.org/doi/10.1145/38713.38742
- Shopify Engineering, "Surviving Flashes of High-Write Traffic Using Scriptable Load Balancers". https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-i
- AWS Builders' Library, "Making retries safe with idempotent APIs". https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/
