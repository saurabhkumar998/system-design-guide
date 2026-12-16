# Design a ride-hailing service

> Tier: Arch 25 · Difficulty: hard · Concepts: [geospatial indexing](../../concepts/08-specialised/geospatial.md), [real-time delivery](../../concepts/08-specialised/realtime-delivery.md), [sharding](../../concepts/03-distributing-data/sharding.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)

**In one line:** build Uber, Ola or Lyft: millions of drivers stream their locations, riders request trips, the system matches each rider to a good nearby driver in seconds, tracks the trip live, and charges the right fare.

<!-- anim: rh-flow -->

## 1. Clarify requirements

**Functional**

- Drivers go online and share location; riders see nearby cars and a price quote.
- Request a ride, match with a driver, driver accepts, live tracking for both sides.
- Trip life cycle: requested, accepted, arrived, in progress, completed or cancelled.
- Fare calculation (distance, time, surge) and payment at the end; ratings.

**Non-functional**

- 5M drivers online at peak worldwide, location update every 4 seconds.
- Match within a few seconds; ETA and map updates feel live (under 1 s lag).
- A driver is never assigned two trips at once; trips and payments are never lost.
- Highly available per city; one city's outage must not affect others.

**Out of scope:** routing engine and map data internals (treat ETA as a service), pooling and shared rides (mention), driver onboarding.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Location updates | 5M ÷ 4 s | 1.25M writes per second |
| Update size | 100 B × 1.25M | 125 MB/s in; only the latest position matters for matching |
| Trips | 30M per day | About 350 per second, peaks around 2k |
| Live index memory | 5M drivers × 200 B | 1 GB: fits in memory, sharded by city |
| GPS history | 1.25M × 100 B × 86,400 | About 10 TB per day to a log for fares and analytics |

<!-- anim: rh-search -->

## 3. API design

```text
# Driver app (WebSocket)
-> location {lat, lng, heading, speed, status: available | on_trip, ts}
<- offer    {trip_id, pickup, eta, expires_in: 15}
-> accept   {trip_id}  |  decline {trip_id}
-> trip_event {trip_id, type: arrived | started | completed}

# Rider app
GET  /v1/quotes?pickup=…&drop=…        -> {quote_id, fare_estimate, surge, expires_at}
POST /v1/trips {quote_id}  Idempotency-Key: …   -> {trip_id, status: REQUESTED}
GET  /v1/trips/{id}                    -> status, driver, live location channel
POST /v1/trips/{id}/cancel
```

## 4. Data model

```mermaid
erDiagram
    DRIVER_LOCATION {
        bigint driver_id PK
        string cell_id "H3 or geohash cell"
        double lat
        double lng
        string status "available, offered, on_trip"
        timestamp updated_at
    }
    TRIP {
        bigint trip_id PK
        bigint rider_id
        bigint driver_id
        string city_id
        string status
        string pickup
        string dropoff
        string quote_id
        decimal fare
        int version
    }
    QUOTE {
        string quote_id PK
        decimal estimate
        float surge_multiplier
        timestamp expires_at
    }
    TRIP_EVENT {
        bigint trip_id PK
        bigint seq PK
        string type
        timestamp at
    }
    TRIP ||--o{ TRIP_EVENT : records
```

- Driver locations: in-memory, sharded by city or region, indexed by cell; overwritten on every update (no history in the hot path).
- Trips: a durable database partitioned by city (or trip id), with a state machine and optimistic concurrency.
- GPS traces: a log stream into cold storage.

## 5. High-level design

```mermaid
flowchart TB
    DA[Driver apps]:::client --> GW[WebSocket gateways]:::edge
    RA[Rider apps]:::client --> GW
    RA --> API[Rider API]:::svc
    GW --> LOC[Location service<br/>in-memory geo index per city]:::cache
    GW --> LS[[Location stream]]:::queue
    LS --> HIST[(GPS history<br/>for fares, analytics)]:::db
    LS --> SURGE[Supply and demand per cell<br/>surge pricing]:::svc
    API --> PR[Pricing and quotes]:::svc
    API --> TS[Trip service<br/>state machine]:::svc
    TS --> TDB[(Trips DB, by city)]:::db
    TS --> MA[Matcher per city]:::svc
    MA --> LOC
    MA --> ETA[ETA and routing service]:::svc
    MA --> GW
    TS --> PAY[Payments]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Match and assign

```mermaid
sequenceDiagram
    participant R as Rider
    participant T as Trip service
    participant M as Matcher
    participant L as Location index
    participant G as Gateway
    participant D as Driver
    R->>T: request trip with quote id
    T->>M: match trip 9
    M->>L: available drivers near pickup
    L-->>M: 12 candidates
    M->>M: rank by routed ETA
    M->>L: status offered for driver 42 (compare and set)
    M->>G: offer to driver 42, 15 s
    G->>D: offer
    D-->>G: accept
    M->>T: assign driver 42 to trip 9
    T-->>R: driver on the way
```

1. Drivers stream positions to gateways; the location service keeps the latest position per driver in an in-memory cell index; the raw stream goes to a log.
2. The rider gets a quote (price and surge locked for a few minutes), then requests a trip.
3. The city's matcher finds candidates in nearby cells, ranks by routed ETA, and offers to one driver at a time after marking them "offered" atomically.
4. On accept, the trip is assigned; both sides get live updates through their sockets; state changes are written to the trips database.
5. Failure path: offer timeouts move to the next driver; a location-service node crash is rebuilt within seconds from the next round of driver updates; the trip state lives in the database, so gateway or matcher restarts don't lose trips.

## 6. Deep dives

### Deep dive 1: indexing moving drivers

<!-- anim: geohash-grid -->

- Cells (geohash, Google S2, Uber H3 hexagons) turn "nearby" into "same or neighbouring cell", a hash lookup. Hexagons have equal-distance neighbours, nice for supply and demand maps.
- Every update moves the driver between cells at most: remove from old cell set, add to new one. In memory this costs microseconds.
- Don't store live locations in a disk database with a spatial index: 1.25M writes per second of data that is stale in 4 seconds.
- Shard by city or region: matching never crosses cities, and each city's index fits in memory with replicas for failover.

### Deep dive 2: matching and consistency

- Greedy nearest-driver is simple; **batched matching** (collect requests for a couple of seconds, solve an assignment problem across the city) gives better global ETAs.
- Use routed ETA, not straight-line distance.
- Exactly one trip per driver: driver status changes are compare-and-set (`available → offered → on_trip`), and offers expire.
- Trips are state machines with versioned updates; idempotency keys on trip requests stop duplicate trips from retried taps.

<!-- anim: redis-lock -->

### Deep dive 3: live tracking, surge and fares

<!-- anim: ws-fanout -->

- Live location to the rider: the driver's update is forwarded over the rider's socket (pub/sub keyed by trip), throttled to what the screen needs.
- Surge: a stream job counts open requests and available drivers per cell per minute; the multiplier is fixed in the quote so the rider isn't surprised.
- Fare: computed after the trip from the recorded GPS trace (snapped to roads), not from the estimate, then charged through payments with an idempotency key.
- Mobile networks drop: the driver app buffers events and replays them with sequence numbers.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Apps]:::client --> S1[One service + PostGIS]:::svc
    end
    subgraph X100[100x]
      A2[Apps]:::client --> G2[Gateway fleet]:::edge --> L2[In-memory geo index per city]:::cache
      G2 --> K2[[Location log]]:::queue
      M2[Matcher per city, batched]:::svc --> L2
      T2[(Trips DB by city)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Location writes | Over a million per second | In-memory index, latest value only, log for history |
| Hot city at peak | New Year's Eve | Shard a big city into regions, batch matching |
| Double assignment | Concurrent matchers | CAS on driver status, offer expiry |
| ETA service load | Every candidate needs ETA | Rough pre-filter by distance, cache road segments |
| Region outage | Data centre loss | City-level failover; drivers re-report positions |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| In-memory cell index | Spatial database | Write rate and freshness |
| Shard by city | Global index | Matching is local; failures isolated |
| Offer to one driver at a time | Broadcast to many | No double accepts; fair to drivers |
| Fare from GPS trace | Fare from quote | Matches what actually happened (with a quoted cap or upfront price as a product choice) |
| Batched matching | Pure greedy | Better city-wide ETAs for a small delay |

## 9. Senior signals

- Separates high-rate, ephemeral location data from durable trip data.
- Explains cell-based indexing and why not a spatial database for live positions.
- Prevents double assignment with atomic state changes and offer timeouts.
- Shards by city and plans city-level failure isolation.
- Covers surge, quotes and fare calculation from traces.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify flows, scale, latency, guarantees |
| 5 to 10 | Estimate location writes, trips, memory |
| 10 to 15 | APIs and data model |
| 15 to 25 | Location ingestion and geo index |
| 25 to 35 | Matching, offers, assignment consistency |
| 35 to 42 | Live tracking, surge, fares, payments |
| 42 to 45 | Sharding, failures, trade-offs |

**Common mistakes:** writing every GPS ping to a relational table; straight-line distance only; broadcasting a trip to many drivers without a lock; one global matcher.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Book rides | Plus tracking | Plus scale, latency, one-trip-per-driver |
| Estimation | None | Trips | Location write rate and memory |
| Location index | SQL table | Geohash | In-memory cells, sharded, latest value only |
| Matching | Nearest driver | ETA ranking | Offers with timeouts, batching |
| Consistency | Ignored | Locks | CAS state machine, idempotent requests |
| Real-time | Polling | WebSockets | Gateways, pub/sub per trip, throttling |
| Pricing and fares | Ignored | Surge | Quotes, stream-based surge, fare from trace |

## 12. Concepts used

- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)

## References

- Uber Engineering, "H3: Uber's Hexagonal Hierarchical Spatial Index", 2018. https://www.uber.com/blog/h3/
- H3 documentation. https://h3geo.org/docs/
- Google, "S2 Geometry". https://s2geometry.io/
- Lyft Engineering, "Matchmaking in Lyft Line", 2016. https://eng.lyft.com/matchmaking-in-lyft-line-9c2635fe62c4
