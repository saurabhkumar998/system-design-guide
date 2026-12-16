# Design a geofencing service

> Tier: More problems · Difficulty: medium · Concepts: [geospatial indexing](../../concepts/08-specialised/geospatial.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [Kafka](../../concepts/05-async-events/kafka.md), [idempotency](../../concepts/05-async-events/idempotency.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md)

**In one line:** let businesses draw areas on a map (stores, delivery zones, depots), and emit reliable enter, exit and dwell events when tracked devices cross them, for millions of devices and fences.

<!-- anim: gf-jitter -->

## 1. Clarify requirements

**Functional**

- Create, update and delete fences: circles and polygons, with names and metadata.
- Attach fences to audiences (all users of an app, one fleet, one courier).
- Events: enter, exit, dwell (inside for N minutes), delivered by webhook or push.
- Query: which fences contain this point; which devices are inside this fence now.

**Non-functional**

- 10M active devices, one ping every 10 to 60 seconds; 50M fences.
- Event latency under 10 seconds from ping.
- No flapping: one enter and one exit per real visit.
- At-least-once delivery with event ids; ordered per device and fence.

**Out of scope:** on-device fencing details (mention as an option), map editing UI.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Pings | 10M ÷ 20 s average | 500K per second |
| Fence index | 50M fences, covered by about 10 cells each | 500M cell entries, sharded |
| State | Devices × fences they are inside (few) | Tens of millions of small records |
| Events | A few per device per day | Under 1K per second average |

<!-- anim: est-calc -->

## 3. API design

```text
POST   /v1/fences  {name, shape: {type: "polygon", points: [...]}, audience, dwell_seconds}
DELETE /v1/fences/{id}
POST   /v1/locations  [{device_id, lat, lng, accuracy_m, device_time}]   (batched)
GET    /v1/fences/contains?lat=...&lng=...
GET    /v1/fences/{id}/devices
Webhook out: {event_id, type: "enter" | "exit" | "dwell", device_id, fence_id, at}
```

## 4. Data model

```mermaid
erDiagram
    FENCE {
        string fence_id PK
        string owner_id
        string shape "circle or polygon"
        string audience
        int dwell_seconds
        int version
    }
    FENCE_CELL {
        string cell_id PK
        string fence_id PK
    }
    DEVICE_FENCE_STATE {
        string device_id PK
        string fence_id PK
        string state "outside, inside"
        timestamp since
        int pending_count
    }
    FENCE ||--o{ FENCE_CELL : covers
    FENCE ||--o{ DEVICE_FENCE_STATE : tracks
```

## 5. High-level design

```mermaid
flowchart TB
    D[Devices]:::client --> IN[Location ingest]:::edge --> K[[Stream partitioned by device]]:::queue
    K --> EV[Fence evaluators]:::svc
    EV --> FI[(Fence index: cell to fences, in memory)]:::cache
    EV --> ST[(Device-fence state)]:::cache
    EV --> OUT[[Events]]:::queue --> WH[Webhook and push delivery with retries]:::svc
    ADM[Fence admin API]:::client --> FDB[(Fences DB)]:::db --> FI
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: gf-flow -->

### Evaluating one ping

```mermaid
sequenceDiagram
    participant K as Stream
    participant E as Evaluator
    participant I as Fence index
    participant S as State store
    participant O as Events
    K->>E: device 7 at lat, lng, accuracy 15 m
    E->>I: fences covering this cell
    I-->>E: 3 candidate fences
    E->>E: exact point-in-polygon tests
    E->>S: compare with previous state
    E->>O: enter fence 881 with event id
```

1. Fences are converted to a set of covering cells (S2 or H3) when created; the cell-to-fence map is loaded into evaluators.
2. Pings are partitioned by device so each device is processed in order by one evaluator.
3. Each ping looks up candidate fences in its cell, then runs exact tests only on those.
4. The evaluator compares with stored state and applies buffer, consecutive-ping and dwell rules.
5. Transitions become events with deterministic ids (device, fence, transition, time); delivery retries with backoff.
6. Failure path: if an evaluator dies, its partitions move to another; state lives in a shared store or is checkpointed, so no transitions are lost or duplicated beyond what event ids can drop.

## 6. Deep dives

### Deep dive 1: indexing fences

- Cover each fence with cells at a few levels (big cells inside, small cells on the boundary).
- Cells fully inside the fence can answer "inside" without an exact test.
- Polygon tests (ray casting) only for boundary cells.

<!-- anim: geohash-grid -->

### Deep dive 2: noise and flapping

- GPS error of 10 to 50 m; low-accuracy pings can be ignored or weighted.
- Hysteresis: enter at the fence, exit only beyond fence plus a margin.
- Require two consecutive pings (or a minimum time) before changing state; dwell events after N minutes inside.

### Deep dive 3: delivery semantics

- Event ids make delivery idempotent for receivers.
- Per device and fence ordering comes from the device partition.
- On-device geofencing (phone operating systems offer it) saves battery for a small number of fences; the server handles large numbers and fleets.

<!-- anim: idempotent-retry -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> D1[(PostGIS query per ping)]:::db
    end
    subgraph X100[100x]
      K2[[Stream by device]]:::queue --> E2[Evaluators with in-memory fence index]:::svc
      E2 --> S2[(Sharded state store)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Database spatial query per ping | 500K pings per second | In-memory cell index in evaluators |
| Fence index too big | 50M fences | Shard index by cell range; route pings by cell to a second stage |
| Event storms | Stadium empties | Queue and rate-limit webhook delivery per customer |
| Flapping | Devices near edges | Hysteresis and dwell rules |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Partition by device | Partition by fence | Ordered per device, state local |
| Cell covering plus exact test | Exact test against all fences | Speed |
| Buffer and consecutive pings | Raw transitions | No flapping, small delay |

## 9. Senior signals

- Pre-indexes fences by cells and tests exactly only near boundaries.
- Keeps per device-fence state and handles GPS noise explicitly.
- Defines delivery with event ids and ordering.
- Knows when on-device fencing is enough.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify fence types, events, scale |
| 5 to 10 | Estimate pings and fences |
| 10 to 15 | API and data |
| 15 to 25 | Ping evaluation pipeline |
| 25 to 35 | Noise, dwell, state |
| 35 to 45 | Delivery, scaling, trade-offs |

**Common mistakes:** querying the database for every ping; no hysteresis; losing ordering by spreading one device across workers.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Enter events | Plus exit | Plus dwell, audiences, delivery guarantees |
| Fence index | Scan all | Spatial DB | Cell covering in memory with exact tests |
| Pipeline | Synchronous API | Queue | Stream partitioned by device |
| State | None | Last state | Per device-fence state with rules |
| Noise | Ignored | Accuracy filter | Hysteresis, consecutive pings, dwell |
| Delivery | Fire and forget | Retries | Event ids, ordering, per-customer limits |
| Scale | Ignored | More servers | Sharded index and state |

## 12. Concepts used

- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)

## References

- S2 Geometry. https://s2geometry.io/
