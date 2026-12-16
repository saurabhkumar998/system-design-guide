# Design a bike sharing system

> Tier: More problems · Difficulty: medium · Concepts: [geospatial](../../concepts/08-specialised/geospatial.md), [idempotency](../../concepts/05-async-events/idempotency.md), [message queues](../../concepts/05-async-events/message-queues.md), [time-series](../../concepts/07-storage/time-series.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** a city bike service where riders find a nearby bike, unlock it with their phone, ride, return it to a dock or zone and pay, while operators keep bikes where people need them.

<!-- anim: bs-rebalance -->

## 1. Clarify requirements

**Functional**

- Map of stations or free-floating bikes with live availability; reserve for a few minutes.
- Unlock by QR scan; ride; end by docking or locking in an allowed zone.
- Pricing per minute or pass; payments; trip history.
- Operator tools: rebalancing tasks, maintenance, battery swaps for e-bikes.

**Non-functional**

- 100K bikes across cities; 1M trips a day; peaks at commute times.
- Unlock within 3 seconds; must work with poor connectivity.
- Trips must never be charged twice or lost.
- Locks are IoT devices with limited battery and flaky cellular links.

**Out of scope:** hardware design, insurance.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Trips | 1M a day, 3x peak | About 35 unlocks per second at peak |
| Telemetry | 100K bikes × 1 GPS ping per 30 s while riding, less when parked | Thousands of messages per second |
| Availability reads | Riders opening the map | Thousands per second, cached |
| Trip records | 1M a day × 1 KB | 1 GB a day |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/bikes/nearby?lat&lng&radius=500        -> stations and bikes with availability
POST /v1/reservations {bike_id}                  -> held 10 min
POST /v1/trips        {bike_id, qr_payload}      (Idempotency-Key) -> {trip_id, state: unlocking}
GET  /v1/trips/{id}                              -> state, duration, cost
Lock <-> IoT gateway (MQTT): unlock command, lock events, GPS, battery, signed offline tokens
Operator: GET /v1/ops/rebalance-tasks
```

## 4. Data model

```mermaid
erDiagram
    BIKE {
        string bike_id PK
        string lock_id
        string state "available, reserved, in_use, maintenance"
        string station_id
        float lat
        float lng
        int battery
    }
    STATION {
        string station_id PK
        float lat
        float lng
        int docks
        int bikes_available
    }
    TRIP {
        string trip_id PK
        string rider_id
        string bike_id FK
        string state "unlocking, riding, ended, paid"
        timestamp started_at
        timestamp ended_at
        int cost_minor
    }
    TELEMETRY {
        string bike_id PK
        timestamp at PK
        float lat
        float lng
    }
    BIKE ||--o{ TRIP : used_in
    STATION ||--o{ BIKE : docks
```

## 5. High-level design

```mermaid
flowchart TB
    APP[Rider app]:::client --> API[API gateway]:::edge
    API --> TRIP[Trip service<br/>state machine]:::svc --> TDB[(Trips DB)]:::db
    API --> AV[Availability service]:::svc --> GEO[(Geo index of bikes and stations)]:::cache
    TRIP --> IOT[IoT gateway<br/>MQTT]:::edge --> LOCK[Smart locks]:::client
    LOCK --> IOT --> TEL[[Telemetry and lock events]]:::queue
    TEL --> TRIP
    TEL --> AV
    TEL --> TS[(Telemetry store)]:::db
    TRIP --> PAY[Payments]:::svc
    TS --> OPS[Rebalancing planner]:::svc --> CREW[Operator app]:::client
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: bs-flow -->

### Unlock

```mermaid
sequenceDiagram
    participant A as App
    participant T as Trip service
    participant G as IoT gateway
    participant L as Lock
    A->>T: start trip bike 4471, idempotency key
    T->>T: bike available, rider ok, create trip unlocking
    T->>G: unlock command
    G->>L: unlock
    L-->>G: unlocked
    G-->>T: lock event
    T->>T: trip riding, start clock
    T-->>A: ride started
```

1. Riders find bikes through a geo index updated from lock events.
2. Starting a trip is idempotent; the bike is atomically moved from available to in use (conditional update) so two riders cannot take the same bike.
3. The unlock command travels over MQTT; the trip starts only when the lock confirms.
4. Ending is driven by the lock event (docked or locked in a zone), so it works even if the phone is offline.
5. Payment is charged per trip with an idempotency key.
6. Failure path: if the lock cannot be reached, the app gets a signed short-lived token to unlock over Bluetooth; lock events are uploaded later and reconcile the trip.

## 6. Deep dives

### Deep dive 1: the trip state machine

- States: unlocking, riding, ended, paid (plus cancelled, disputed). Each transition is a conditional update on the current state.
- Events from the lock can arrive late or twice; the state machine ignores duplicates.
- Timeouts: unlocking that never confirms is cancelled; riding with no end after hours triggers checks.

<!-- anim: om-states -->

### Deep dive 2: devices and connectivity

- Locks keep an MQTT connection, send heartbeats sparingly to save battery.
- Offline unlock with signed tokens verified by the lock's public key.
- Locks buffer events and sequence-number them, so the server can order and deduplicate.

### Deep dive 3: rebalancing

- Predict demand per station and hour from history; plan truck routes to move bikes from full to empty stations.
- Incentives for riders to take bikes on useful trips.
- E-bikes add battery swaps to the same task planning.

<!-- anim: geohash-grid -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> S1[Server]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      A2[Apps]:::client --> T2[Trip service per city]:::svc --> D2[(Trips sharded by city)]:::db
      L2[Locks]:::client --> G2[MQTT gateway fleet]:::edge --> Q2[[Events]]:::queue --> T2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Double booking | Two riders, one bike | Conditional state update |
| Connectivity | Garages, tunnels | Bluetooth tokens, buffered events |
| Commute peaks | Morning rush | Rebalancing, incentives |
| Device connections | 100K locks | MQTT gateway fleet |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Lock event ends trip | App ends trip | Works offline, harder to cheat |
| Shard by city | Global DB | Natural isolation |
| Signed offline tokens | Online only | Reliability |

## 9. Senior signals

- Models trips as a state machine with idempotent transitions.
- Handles IoT unreliability with acknowledgements and offline tokens.
- Prevents double booking.
- Thinks about rebalancing as an operational system.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify docks versus free-floating, scale |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Unlock and ride flow |
| 25 to 35 | Devices and failures |
| 35 to 45 | Rebalancing, scaling, trade-offs |

**Common mistakes:** starting the clock before the lock confirms; ignoring offline locks; non-idempotent payments.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Rent bikes | Plus payments | Plus devices, rebalancing, offline |
| Discovery | List | Geo query | Geo index with live availability |
| Trip | Flag | States | Conditional transitions, idempotency |
| Devices | Ignored | Commands | Acks, offline tokens, buffered events |
| Payments | Charge | Retries | Idempotent per trip |
| Operations | Ignored | Manual | Demand prediction, tasks, incentives |
| Scale | Ignored | Replicas | Shard by city, MQTT fleet |

## 12. Concepts used

- [Geospatial](../../concepts/08-specialised/geospatial.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Time-series](../../concepts/07-storage/time-series.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- MQTT, "MQTT Version 5.0" (OASIS). https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.html
- General Bikeshare Feed Specification (GBFS). https://gbfs.org/
