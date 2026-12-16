# Design an ETA service

> Tier: More problems · Difficulty: hard · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [time-series data](../../concepts/07-storage/time-series.md), [caching](../../concepts/04-performance/caching.md), [geospatial indexing](../../concepts/08-specialised/geospatial.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** answer "how long from A to B if I leave now?" in a few milliseconds for millions of requests per minute, using a road graph, live and historical segment speeds learned from GPS traces, and a model that corrects the remaining error.

<!-- anim: eta-blend -->

## 1. Clarify requirements

**Functional**

- ETA for a pair of points and a departure time, for car, bike, walking.
- Batch ETAs: many drivers to one pickup (for dispatch), one origin to many destinations.
- Live updates during a trip (re-estimate as the vehicle moves).
- Optionally a range (p50 and p90) instead of a single number.

**Non-functional**

- 1M ETA requests per minute at peak, many as batches; p99 under 50 ms per pair.
- Accuracy measured against actual trips (mean absolute error, bias).
- Speeds updated within a minute or two of traffic changes.

**Out of scope:** turn-by-turn navigation UI, map editing.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Road graph (one large country) | 50M segments × 50 bytes | About 2.5 GB in memory per router |
| Historical speeds | 50M × 7 days × 96 slots × 1 byte | About 34 GB, compressed and only for busy segments |
| GPS traces in | 2M active drivers ÷ 4 s | 500K points per second |
| ETA requests | 1M per minute + batches | Thousands of routes per second; many routers |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/eta  {origin, destination, depart_at, mode}  -> {seconds, p90_seconds, distance_m, route_id}
POST /v1/eta/matrix  {origins: [...], destinations: [...], depart_at}  -> seconds[][]
POST /v1/eta/trip/{trip_id}/update  {current_location}   -> remaining seconds
Internal: trace events in, segment speed updates out
```

## 4. Data model

```mermaid
erDiagram
    SEGMENT {
        string segment_id PK
        string from_node
        string to_node
        int length_m
        int free_flow_kmh
        string road_class
    }
    HIST_SPEED {
        string segment_id PK
        int weekday PK
        int slot_15min PK
        int speed_kmh
    }
    LIVE_SPEED {
        string segment_id PK
        int speed_kmh
        int sample_count
        timestamp updated_at
    }
    PREDICTION_LOG {
        string request_id PK
        int predicted_s
        int actual_s
        string features
    }
    SEGMENT ||--o{ HIST_SPEED : profile
    SEGMENT ||--|| LIVE_SPEED : current
```

## 5. High-level design

```mermaid
flowchart TB
    C[Callers: rider app, dispatch, pricing]:::client --> E[ETA service]:::svc
    E --> R[Routers: graph + shortcuts in memory]:::svc
    R --> SP[(Segment speeds: live + historical)]:::cache
    E --> ML[Correction model]:::svc
    G[Driver GPS traces]:::client --> K[[Trace stream]]:::queue --> MM[Map matching]:::svc --> AG[Speed aggregation per segment per minute]:::svc --> SP
    AG --> H[(Speed history)]:::db --> HB[Nightly historical profiles]:::svc --> SP
    E --> PL[[Prediction log]]:::queue --> EVAL[Accuracy and retraining]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: eta-flow -->

### One ETA request

```mermaid
sequenceDiagram
    participant C as Caller
    participant E as ETA service
    participant R as Router
    participant S as Speeds
    participant M as Model
    C->>E: A to B, depart now
    E->>R: route
    R->>S: segment weights at arrival times
    R-->>E: route and raw time
    E->>M: features and raw time
    M-->>E: corrected time and range
    E-->>C: 17 minutes
```

1. The router finds the best path over an in-memory graph with precomputed shortcuts, so a city-scale query takes milliseconds.
2. Segment weights come from live speeds for segments reached soon and historical profiles for segments reached later.
3. A model corrects the raw sum using route features (turns, signals, road classes), time, weather and pickup or drop-off overhead.
4. Every prediction is logged; when the trip ends, actual time is joined to measure error and retrain.
5. GPS traces are matched to roads and aggregated into per-segment speeds every minute.
6. Failure path: if live speeds are missing or stale for a segment, fall back to historical, then free-flow speed; if the model is down, return the raw sum with a wider range.

## 6. Deep dives

### Deep dive 1: fast routing

- Plain Dijkstra over a country graph is too slow; precompute shortcuts (contraction hierarchies or similar) once, and apply changing weights with a fast customisation step.
- Partition the graph by region; most trips stay in one city.
- Cache matrix results for popular cells for a short time.

<!-- anim: mn-search -->

### Deep dive 2: speeds from GPS traces

- Map matching snaps noisy points to the most likely road sequence.
- Aggregate per segment in short windows; require a minimum number of samples, otherwise trust historical.
- Historical profiles per weekday and 15-minute slot, rebuilt nightly.

<!-- anim: stream-windows -->

### Deep dive 3: measuring and improving accuracy

- Log prediction, features and actual; track error by city, time and trip length.
- Bias matters: always-early ETAs annoy riders; always-late ones hurt dispatch.
- Roll out new models with shadow traffic and A/B tests.

<!-- anim: ab-calc -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Router per request]:::svc --> S1[(Static speeds)]:::db
    end
    subgraph X100[100x]
      E2[ETA tier]:::svc --> R2[Regional routers with shortcuts]:::svc --> C2[(Speed cache, refreshed each minute)]:::cache
      K2[[Trace stream]]:::queue --> C2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Route compute time | Long trips, many requests | Shortcut preprocessing, regional partitioning |
| Matrix requests | Dispatch asks for 50 × 1 ETAs | One-to-many search, batching |
| Sparse data | Night time, small roads | Historical and free-flow fallbacks |
| Stale traffic | Incident just happened | Minute-level updates, incident feeds |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Graph plus learned correction | Pure end-to-end model | Explainable, route-aware, model fixes the rest |
| Blend live and historical | Live only | Far segments will not have today's live speed |
| Precomputed shortcuts | Plain search | Millisecond queries |

## 9. Senior signals

- Splits ETA into routing, segment speeds and a correction model.
- Explains why far segments use historical speeds.
- Builds the feedback loop from actual trips.
- Handles batch requests and fallbacks.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify callers, batches, accuracy goals |
| 5 to 10 | Estimate graph and traffic |
| 10 to 15 | API and data |
| 15 to 25 | Routing and segment speeds |
| 25 to 35 | Live speeds from traces, correction model |
| 35 to 45 | Accuracy loop, scaling, trade-offs |

**Common mistakes:** distance divided by average speed; live speeds for the whole route; no feedback loop; ignoring batch callers.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | One ETA | Plus batches | Plus ranges, live trip updates, accuracy metric |
| Routing | Straight line | Dijkstra | Shortcuts, regional partitions |
| Speeds | Constant | Historical | Live near, historical far, fallbacks |
| Traces | None | Raw points | Map matching, windows, minimum samples |
| Model | None | Fixed overhead | Learned correction with features |
| Feedback | None | Logs | Prediction vs actual, retraining, A/B |
| Scale | Ignored | Cache | Batching, regional routers, speed cache |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Time-series data](../../concepts/07-storage/time-series.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Observability](../../concepts/08-specialised/observability.md)
