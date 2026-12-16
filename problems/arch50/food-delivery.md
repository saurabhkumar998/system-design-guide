# Design a food delivery platform

> Tier: Arch 50 · Difficulty: medium · Concepts: [geospatial indexing](../../concepts/08-specialised/geospatial.md), [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md), [message queues](../../concepts/05-async-events/message-queues.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [real-time delivery](../../concepts/08-specialised/realtime-delivery.md)

**In one line:** build Swiggy, Zomato or DoorDash: customers find nearby restaurants, order and pay; restaurants accept and cook; the system assigns couriers so food arrives hot, and everyone sees live status and ETAs.

<!-- anim: fd-flow -->

## 1. Clarify requirements

**Functional**

- Discovery: restaurants that deliver to my location, open now, with menus, search and filters, delivery-time estimates.
- Cart, checkout, payment; restaurant accepts and sets prep time.
- Courier dispatch, pickup, live tracking, delivery; notifications at each step.
- Ratings, refunds and support for missing items.

**Non-functional**

- 3M orders per day, 3× at dinner peak; 50M daily users browsing.
- Discovery under 200 ms; ETA accurate within a few minutes.
- Orders and payments never lost or duplicated; the order flow tolerates restaurant and courier no-shows.
- City-level isolation: one city's incident doesn't affect others.

**Out of scope:** restaurant onboarding and menu management tools, grocery (mention the differences), ads.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Orders | 3M per day, 50% in 3 peak hours | About 140 per second at peak |
| Browsing | 50M users × 20 requests | About 12k per second, 40k at peak: cache-heavy |
| Couriers online | Peak orders per hour × 32 minutes ÷ utilisation | About 300k at national peak |
| Location updates | 300k ÷ 5 s | 60k per second |
| Order events | 10 state changes per order | 1.4k per second at peak |

<!-- anim: fd-capacity -->

## 3. API design

```text
GET  /v1/restaurants?lat=…&lng=…&q=biryani&cursor=…   -> restaurants with ETA, fee, open status
GET  /v1/restaurants/{id}/menu
POST /v1/orders                 {restaurant_id, items, address_id, payment}  Idempotency-Key
GET  /v1/orders/{id}            -> status, courier location, ETA   (plus a WebSocket for live updates)

# Restaurant app
POST /v1/restaurant/orders/{id}/accept   {prep_minutes}
POST /v1/restaurant/orders/{id}/ready

# Courier app
-> location {lat, lng, ts}       (stream)
<- offer {order_id, pickup_eta}  -> accept | decline
POST /v1/courier/orders/{id}/picked_up  | delivered {photo}
```

## 4. Data model

```mermaid
erDiagram
    RESTAURANT {
        bigint restaurant_id PK
        string geo_cell
        string delivery_polygon
        bool is_open
        int avg_prep_min
    }
    MENU_ITEM {
        bigint item_id PK
        bigint restaurant_id FK
        string name
        decimal price
        bool available
    }
    ORDERS {
        bigint order_id PK
        bigint customer_id
        bigint restaurant_id
        bigint courier_id
        string city
        string status
        timestamp promised_at
        int version
    }
    COURIER_STATE {
        bigint courier_id PK
        string geo_cell
        string status "idle, to_restaurant, to_customer"
        string active_orders
    }
    RESTAURANT ||--o{ MENU_ITEM : offers
    RESTAURANT ||--o{ ORDERS : receives
```

Orders live in a relational store partitioned by city (state machine with versioned updates); restaurants and menus in a search index for discovery; courier positions in an in-memory geo index.

## 5. High-level design

```mermaid
flowchart TB
    CU[Customer app]:::client --> GW[API gateway]:::edge
    GW --> DS[Discovery service<br/>geo filter + ranking]:::svc
    DS --> IDX[(Restaurant search index<br/>geo + text + availability)]:::db
    DS --> ETA[ETA service<br/>ML: prep + travel]:::svc
    GW --> OS[Order service<br/>state machine]:::svc
    OS --> ODB[(Orders DB by city)]:::db
    OS --> PAY[Payments]:::svc
    OS --> BUS[[Order events]]:::queue
    BUS --> DP[Dispatch per city<br/>batching, assignment]:::svc
    DP --> LOC[(Courier geo index)]:::cache
    CO[Courier app]:::client --> LOC
    BUS --> NT[Notifications + live tracking]:::svc
    RA[Restaurant app]:::client --> OS
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Order life cycle

```mermaid
sequenceDiagram
    participant C as Customer
    participant O as Order service
    participant R as Restaurant
    participant D as Dispatch
    participant K as Courier
    C->>O: place order (idempotency key)
    O->>O: authorise payment, status placed
    O->>R: new order
    R-->>O: accepted, ready in 18 minutes
    O->>D: dispatch, food ready at 19:42
    D->>D: wait, then pick courier arriving about 19:41
    D->>K: offer
    K-->>D: accept
    K->>O: picked up, then delivered
    O->>O: capture payment, status delivered
```

1. Discovery filters restaurants whose delivery area covers the customer, ranks them, and shows ETAs from the ETA model.
2. Placing an order authorises payment and starts a state machine; the restaurant accepts with a prep time.
3. Dispatch times courier assignment to match food readiness, preferring couriers who can batch nearby orders.
4. Location updates feed live tracking and ETA updates; each state change emits an event for notifications and analytics.
5. Failure path: every state has a timeout (restaurant doesn't accept, courier doesn't accept, courier goes dark) with an escalation: re-dispatch, call, or cancel and refund.

## 6. Deep dives

### Deep dive 1: discovery

<!-- anim: geohash-grid -->

- Index restaurants by geo cell and by delivery polygon; a query finds candidate cells around the customer and filters by polygon, open status and current kitchen load.
- Ranking blends relevance, distance, ETA, rating and personal history.
- Heavy caching: results for a cell change slowly; availability flags change fast, so they are applied as a filter at request time.

### Deep dive 2: dispatch and ETA

<!-- anim: rh-search -->

- Unlike ride hailing, the item waits on the kitchen. Assign too early and couriers wait idle at restaurants; too late and food goes cold.
- Batch assignment every few seconds per city zone: build candidate (courier, order bundle) pairs and solve for minimum total lateness.
- ETA = prep time (model per restaurant, time of day, current load) + courier to restaurant + restaurant to customer (routing with live traffic).
- Promise times shown to customers are slightly padded predictions; track the error and retrain.

### Deep dive 3: the order state machine and failure handling

<!-- anim: ec-checkout -->

- States: placed, accepted, courier assigned, at restaurant, picked up, delivered, plus cancelled and refunded branches. Transitions use compare-and-set on a version.
- Payment: authorise at order, capture at delivery (or on pickup), refund partially for missing items.
- Outbox pattern so every state change reliably becomes an event.
- City sharding of orders and dispatch keeps the blast radius small.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Apps]:::client --> M1[Monolith + Postgres with PostGIS]:::svc
    end
    subgraph X100[100x]
      A2[Apps]:::client --> S2[Discovery, orders, dispatch per city]:::svc
      S2 --> I2[(Search index + caches)]:::db
      S2 --> G2[(In-memory courier geo index)]:::cache
      S2 --> Q2[[Order events]]:::queue
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Dinner peak | 3× load in a few hours | Pre-scaling, caching discovery, city sharding |
| Courier shortage | Rain, festivals | Surge pay, wider radius, longer promises, throttle orders |
| Kitchen overload | Popular restaurant | Throttle its visibility, longer ETAs |
| Location writes | Hundreds of thousands of couriers | In-memory geo index, log for history |
| Event fan-out | Many consumers per order event | Partitioned event bus |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Delayed, batched dispatch | Assign immediately | Less courier idle time, hotter food |
| City-partitioned services | Global | Isolation, locality |
| Authorise then capture | Charge upfront | Easy cancellations and partial refunds |
| Search index for discovery | DB geo queries | Text search, ranking, cache-friendly |
| Timeouts on every state | Wait for humans | Orders never get stuck |

## 9. Senior signals

- Models three parties and a state machine with timeouts and escalations.
- Times dispatch to food readiness and batches orders.
- Builds ETAs from prep and travel components and tracks accuracy.
- Uses geo indexing for discovery and couriers, with caching.
- Shards by city and plans for peak and supply shortages.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify parties, flows, scale, peak |
| 5 to 10 | Estimate orders, browsing, couriers, location updates |
| 10 to 15 | APIs and data model |
| 15 to 23 | Discovery |
| 23 to 33 | Order state machine and payments |
| 33 to 41 | Dispatch and ETA |
| 41 to 45 | Peaks, failures, trade-offs |

**Common mistakes:** assigning a courier the moment the order is placed; no timeouts on restaurant acceptance; one global dispatcher; geo queries against the orders database.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Order food | Plus tracking | Plus three parties, peaks, guarantees |
| Estimation | None | Orders | Couriers, location rate, browsing load |
| Discovery | List all | Geo filter | Cells, polygons, ranking, caching |
| Order flow | Single call | State machine | Timeouts, escalations, payments, outbox |
| Dispatch | Nearest courier | ETA-based | Readiness timing, batching, optimisation |
| ETA | Ignored | Distance | Prep + travel model with feedback |
| Scaling | Ignored | Sharding | City isolation, surge, peak handling |

## 12. Concepts used

- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)

## References

- DoorDash Engineering, "Using ML and Optimization to Solve DoorDash's Dispatch Problem", 2021. https://careersatdoordash.com/blog/using-ml-and-optimization-to-solve-doordashs-dispatch-problem/
- Uber Engineering, "Food Discovery with Uber Eats: Building a Query Understanding Engine", 2018. https://www.uber.com/blog/uber-eats-query-understanding/
- Swiggy Bytes, "The Swiggy Delivery Challenge". https://bytes.swiggy.com/the-swiggy-delivery-challenge-part-one-6a2abb4f82f6
