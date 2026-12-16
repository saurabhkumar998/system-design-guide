# Design a shopping cart

> Tier: More problems · Difficulty: easy · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [quorums and conflict resolution](../../concepts/03-distributing-data/quorums.md), [idempotency](../../concepts/05-async-events/idempotency.md), [caching](../../concepts/04-performance/caching.md), [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)

**In one line:** keep each shopper's cart available and correct across devices and sessions, show current prices and stock, survive peak sales, and hand a consistent snapshot to checkout.

<!-- anim: cart-merge -->

## 1. Clarify requirements

**Functional**

- Add, update quantity, remove items; save for later.
- Guest carts (cookie) that merge into the account cart on login.
- Same cart on every device; show current price, promotions and stock.
- Checkout converts the cart into an order.

**Non-functional**

- 100M carts, 20K cart writes per second at sale peaks; reads 3x writes.
- Highly available for writes: losing "add to cart" loses sales.
- Cart operations under 50 ms.
- Carts kept for months.

**Out of scope:** payments, order management, recommendations in the cart.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Carts | 100M × 1 KB | About 100 GB: fits in a replicated key-value store |
| Writes | 20K per second at peak | Single-key operations, easy to shard |
| Reads | 60K per second | Plus price and stock lookups per item |

<!-- anim: est-calc -->

## 3. API design

```text
GET    /v1/cart                         -> items with current prices, stock flags, totals
POST   /v1/cart/items     {sku, qty}    (idempotency key)
PATCH  /v1/cart/items/{sku} {qty}
DELETE /v1/cart/items/{sku}
POST   /v1/cart/merge     {guest_cart_id}   (on login)
POST   /v1/checkout       {cart_version}    -> order draft with frozen prices
```

## 4. Data model

```mermaid
erDiagram
    CART {
        string cart_id PK "user id or guest id"
        bigint version
        timestamp updated_at
        timestamp expires_at
    }
    CART_ITEM {
        string cart_id PK
        string sku PK
        int qty
        timestamp added_at
        int price_seen_minor "for change notices"
    }
    CART ||--o{ CART_ITEM : contains
```

## 5. High-level design

```mermaid
flowchart TB
    U[Web and apps]:::client --> GW[API gateway]:::edge --> CS[Cart service]:::svc
    CS --> KV[(Cart store<br/>replicated KV, by cart id)]:::cache
    CS --> PR[Pricing and promotions]:::svc
    CS --> INV[Inventory availability]:::svc
    CS --> CO[Checkout service]:::svc --> ORD[(Orders)]:::db
    CS --> EV[[Cart events]]:::queue --> AN[Abandoned cart emails, analytics]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: cart-flow -->

### Viewing the cart

```mermaid
sequenceDiagram
    participant U as Shopper
    participant C as Cart service
    participant K as Cart store
    participant P as Pricing
    participant I as Inventory
    U->>C: GET cart
    C->>K: items and quantities
    par enrich
        C->>P: prices and promotions
        C->>I: availability
    end
    C-->>U: items, totals, price change and stock notices
```

1. Carts are stored by cart id in a replicated key-value store; items are a map of SKU to quantity.
2. Changes are per-item operations, so concurrent edits from two devices merge instead of overwriting.
3. Viewing enriches items with current prices, promotions and stock; prices are never trusted from the cart.
4. On login the guest cart merges into the account cart (sum or max quantities by rule).
5. Checkout snapshots the cart version and prices into an order and reserves stock.
6. Failure path: if pricing is slow, show the cart with cached prices marked "updating"; writes still succeed because the cart store is independent.

## 6. Deep dives

### Deep dive 1: availability and merging

- The classic design (Amazon's Dynamo) favoured always-writable carts: replicas accept writes during partitions and merge versions later, so an added item is never lost (a deleted item may reappear, which is the safer error).
- Per-item operations with versions make most merges trivial; same-item conflicts take the latest.

<!-- anim: quorum-lab -->

### Deep dive 2: prices, promotions and stock

- Store only SKU and quantity; compute prices at view time and again at checkout.
- Tell users when a price changed since they added the item.
- Stock is shown as a hint; real reservation happens at checkout.

### Deep dive 3: checkout handoff

- Checkout reads a specific cart version so later edits do not change an order in progress.
- Idempotency key per checkout attempt; clear the cart only after the order is placed.
- Abandoned cart events drive reminders, respecting user preferences.

<!-- anim: idempotent-retry -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> A1[App]:::svc --> D1[(SQL cart tables)]:::db
    end
    subgraph X100[100x]
      U2[Users]:::client --> C2[Cart service]:::svc --> K2[(Sharded replicated KV)]:::cache
      C2 --> P2[Pricing cache]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Lost items | Concurrent whole-cart writes | Per-item operations, merges |
| Pricing load | Every cart view | Price cache, batch lookups |
| Sale peaks | Flash sales | Horizontally sharded KV, autoscaling |
| Stale prices at checkout | Price changes | Recompute at checkout |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Always-writable store | Strongly consistent single leader | Never lose an add, accept rare reappearing items |
| Prices computed at view | Prices stored in cart | Correctness |
| KV store | Relational tables | Simple access by cart id, scale |

## 9. Senior signals

- Chooses availability for writes and explains merge behaviour.
- Never trusts stored prices.
- Handles guest merge and multi-device edits.
- Hands checkout a versioned snapshot with idempotency.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Read and write paths |
| 25 to 35 | Merging and consistency |
| 35 to 45 | Checkout, scaling, trade-offs |

**Common mistakes:** storing prices in the cart; last-writer-wins on the whole cart; reserving stock on add-to-cart.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Add items | Plus devices | Plus guest merge, price changes, checkout |
| Storage | SQL | KV | Replicated KV by cart id with TTL |
| Concurrency | Ignored | Locks | Per-item ops, merge rules |
| Pricing | Stored | Fetched | Fetched with change notices and checkout recompute |
| Stock | Reserve on add | Hint | Hint plus reserve at checkout |
| Checkout | Read cart | Snapshot | Versioned snapshot, idempotent |
| Scale | Ignored | Cache | Sharding, peak handling |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Quorums and conflict resolution](../../concepts/03-distributing-data/quorums.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)

## References

- DeCandia et al., "Dynamo: Amazon's Highly Available Key-value Store" (SOSP 2007). https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
