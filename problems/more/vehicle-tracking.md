# Design a fleet vehicle tracking system

> Tier: More problems · Difficulty: medium · Concepts: [time-series data](../../concepts/07-storage/time-series.md), [Kafka](../../concepts/05-async-events/kafka.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [geospatial indexing](../../concepts/08-specialised/geospatial.md), [real-time delivery](../../concepts/08-specialised/realtime-delivery.md)

**In one line:** collect GPS and telemetry from hundreds of thousands of trucks, show each vehicle's live position on dispatcher maps, keep a queryable history of every trip, and raise alerts for speeding, route deviation and idling.

<!-- anim: veh-order -->

## 1. Clarify requirements

**Functional**

- Devices send position, speed, heading, ignition and fuel every 5 to 10 seconds; they buffer when offline.
- Live map per fleet with vehicles updating every few seconds; "vehicles near this depot".
- Trip history and replay for any vehicle and day; reports (distance, idle time).
- Rules and alerts: speeding, geofences, route deviation, long idle, device silent.

**Non-functional**

- 500K vehicles; live view delay under 5 seconds.
- Never lose accepted data; tolerate late and duplicate pings.
- History kept 1 year at full detail, longer downsampled.
- Multi-tenant: each fleet sees only its vehicles.

**Out of scope:** route planning, driver payroll, video telematics.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Pings | 500K ÷ 5 s | 100K per second |
| Raw size | 100K × 60 bytes | 6 MB per second, about 520 GB per day |
| Compressed history | Time-series compression about 10x | About 50 GB per day, 18 TB per year |
| Live state | 500K × 100 bytes | 50 MB: fits in memory easily |

<!-- anim: ts-compress -->

## 3. API design

```text
Device: MQTT publish fleet/{fleet}/vehicle/{id}/telemetry  [{device_time, lat, lng, speed, heading, ignition}]
GET  /v1/fleets/{id}/vehicles/live            -> snapshot
WS   /v1/fleets/{id}/live                      -> position updates
GET  /v1/vehicles/{id}/track?from=...&to=...   -> points (downsampled to zoom level)
GET  /v1/fleets/{id}/vehicles/near?lat=...&lng=...&radius_m=5000
POST /v1/rules  {fleet_id, type: "speeding", threshold_kmh: 80}
```

## 4. Data model

```mermaid
erDiagram
    VEHICLE {
        string vehicle_id PK
        string fleet_id
        string device_id
    }
    POSITION_POINT {
        string vehicle_id PK
        timestamp device_time PK
        float lat
        float lng
        int speed_kmh
        timestamp received_at
    }
    LIVE_STATE {
        string vehicle_id PK
        timestamp device_time
        float lat
        float lng
        string cell_id
        string status
    }
    ALERT {
        string alert_id PK
        string vehicle_id FK
        string type
        timestamp at
        string state
    }
    VEHICLE ||--o{ POSITION_POINT : records
    VEHICLE ||--|| LIVE_STATE : current
    VEHICLE ||--o{ ALERT : raises
```

## 5. High-level design

```mermaid
flowchart TB
    V[Vehicles]:::client --> GW[MQTT and HTTPS ingest]:::edge --> K[[Stream partitioned by vehicle]]:::queue
    K --> LV[Live state updater]:::svc --> LS[(Latest position + geo index)]:::cache
    K --> HW[History writer]:::svc --> TS[(Time-series store)]:::db
    K --> RE[Rules engine]:::svc --> AL[[Alerts]]:::queue --> N[Notifications]:::svc
    LS --> PUSH[Live map push per fleet]:::svc --> UI[Dispatcher maps]:::client
    TS --> RP[Reports and replay]:::svc --> UI
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: veh-flow -->

### One batch of pings

```mermaid
sequenceDiagram
    participant V as Vehicle
    participant G as Ingest
    participant K as Stream
    participant L as Live state
    participant H as History
    V->>G: 6 buffered pings
    G->>K: append with vehicle id as key
    G-->>V: ack, device drops its buffer
    K->>L: update only if device time is newer
    K->>H: append points in time order
    L-->>V: dispatchers see the new position
```

1. Devices keep a local buffer and send batches; ingest acknowledges only after the stream has stored the batch, so nothing accepted is lost.
2. The stream is partitioned by vehicle, preserving order per vehicle.
3. The live updater writes the latest position with a conditional "newer device time" check and updates a geo index for "near" queries.
4. The history writer appends to a time-series store keyed by vehicle and time, deduplicating by (vehicle, device time).
5. The rules engine keeps small per-vehicle state (speed over threshold for 30 s, idle since, last seen) and emits alerts.
6. Failure path: if the time-series store is slow, the stream absorbs the backlog; live positions and alerts keep working because they are separate consumers.

## 6. Deep dives

### Deep dive 1: ingest at 100K per second

- MQTT keeps connections cheap for devices on mobile networks; HTTPS batching as a fallback.
- Acknowledge after durable write to the stream; devices retry with the same batch id.
- Partition count sized for peak with headroom; the vehicle id key keeps order.

<!-- anim: kafka-groups -->

### Deep dive 2: live state and late data

- Latest position is an in-memory map plus a geo index (cells to vehicles) for "near the depot".
- Conditional updates by device time; history accepts late points in their correct place.
- Push updates to dispatcher maps per fleet over websockets, throttled to a few per second per vehicle.

<!-- anim: ws-fanout -->

### Deep dive 3: history storage and replay

- Time-series layout: partition by vehicle and day; columns compress well (delta encoding of time and coordinates).
- Downsample older data (one point per minute after 1 year).
- Replay and maps request points simplified for the zoom level.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[API]:::svc --> D1[(SQL table of points)]:::db
    end
    subgraph X100[100x]
      K2[[Partitioned stream]]:::queue --> L2[Live state shards]:::cache
      K2 --> T2[(Time-series cluster)]:::db
      K2 --> R2[Rules workers]:::svc
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Row-per-point SQL | Billions of points | Time-series store with compression |
| Map overload | Big fleets | Throttle and cluster markers by zoom |
| Late data | Tunnels, dead zones | Device time ordering, conditional live updates |
| Backlog after outage | Thousands reconnect | Stream absorbs it; consumers catch up independently |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Stream in the middle | Write directly to DB | Isolates consumers, absorbs spikes |
| Device time for ordering | Server arrival time | Correct with late data |
| Separate live and history stores | One store | Very different access patterns |

## 9. Senior signals

- Separates live state, history and rules into independent consumers.
- Handles late and duplicate pings explicitly.
- Sizes storage and uses time-series compression and downsampling.
- Treats silence as a signal.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify live versus history, alerts, retention |
| 5 to 10 | Estimate pings and storage |
| 10 to 15 | API and data |
| 15 to 25 | Ingest and stream |
| 25 to 35 | Live state, late data, history |
| 35 to 45 | Rules, scaling, trade-offs |

**Common mistakes:** a single SQL table for everything; overwriting live position with late pings; polling the DB for the live map.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show position | Plus history | Plus alerts, retention, tenancy |
| Estimates | None | QPS | Storage with compression |
| Ingest | REST per ping | Queue | MQTT, batching, ack after durable write |
| Live state | DB query | Cache | In-memory with geo index, conditional updates |
| History | SQL rows | Partitioned | Time-series store, downsampling |
| Late data | Ignored | Sort later | Device time, dedupe, correct placement |
| Alerts | Polling | Inline | Stream rules with per-vehicle state |

## 12. Concepts used

- [Time-series data](../../concepts/07-storage/time-series.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)

## References

- MQTT specification. https://mqtt.org/mqtt-specification/
