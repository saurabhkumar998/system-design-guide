# Design surge pricing for a ride-hailing app

> Tier: More problems · Difficulty: medium · Concepts: [geospatial indexing](../../concepts/08-specialised/geospatial.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [Kafka](../../concepts/05-async-events/kafka.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [caching](../../concepts/04-performance/caching.md)

**In one line:** measure riders wanting trips and drivers free to take them in every small area of a city, turn the gap into a price multiplier every minute or so, and give each rider a price quote that stays fixed while they decide.

<!-- anim: sp-surge -->

## 1. Clarify requirements

**Functional**

- Divide each city into small cells (for example hexagons around 0.5 to 1 km across).
- Every minute, compute a multiplier per cell from demand (app opens, requests) and supply (free and soon-free drivers).
- Quote a price for a trip using the pickup cell's multiplier; honour the quote for a few minutes.
- Show drivers a heat map of high-multiplier areas.
- Caps and overrides: city-level caps, emergency switch-off, regulatory limits.

**Non-functional**

- Freshness: multipliers under 2 minutes old.
- Quote reads: tens of thousands per second, under 20 ms.
- Stable prices: no flicker between neighbouring cells or consecutive minutes.
- Explainable and auditable: which inputs produced this price.

**Out of scope:** base fare calculation, driver matching itself, long-term pricing experiments platform.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Driver pings | 1M online drivers ÷ 4 s | 250K events per second |
| Rider demand events | 50K per second at peak | Opens, quotes, requests |
| Cells | 500 cities × 20K cells | 10M cells, most empty at any time |
| Multiplier store | Active cells × 50 bytes | Small: a few hundred MB in memory |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/quotes  {pickup, dropoff, product}  -> {quote_id, fare_minor, multiplier, expires_at}
POST /v1/rides   {quote_id, ...}               -> honours the quoted fare if not expired
GET  /v1/driver/heatmap?bbox=...               -> [{cell, multiplier}]
Internal: PUT /v1/pricing/overrides  {city, cap, disabled}
Events in: driver_location, driver_state, rider_open, quote_requested, ride_requested
```

## 4. Data model

```mermaid
erDiagram
    CELL_STATE {
        string cell_id PK
        timestamp window_end PK
        int demand
        int supply
        float raw_multiplier
        float smoothed_multiplier
    }
    QUOTE {
        string quote_id PK
        string rider_id
        string pickup_cell
        float multiplier
        int fare_minor
        timestamp expires_at
    }
    OVERRIDE {
        string city_id PK
        float cap
        bool disabled
        string reason
    }
    CELL_STATE ||--o{ QUOTE : priced
```

## 5. High-level design

```mermaid
flowchart TB
    D[Driver apps]:::client --> GW[Ingest gateway]:::edge
    R[Rider apps]:::client --> GW
    GW --> K[[Event stream partitioned by city]]:::queue
    K --> AGG[Stream job: supply and demand per cell per minute]:::svc
    AGG --> MOD[Pricing model: gap to multiplier, smoothing, caps]:::svc
    MOD --> KV[(Multiplier store, in memory)]:::cache
    MOD --> HIST[(History for audit and training)]:::db
    R --> PR[Quote service]:::svc --> KV
    PR --> QDB[(Quotes with expiry)]:::cache
    OV[Ops overrides]:::client --> MOD
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: sp-flow -->

### Quoting a trip

```mermaid
sequenceDiagram
    participant R as Rider app
    participant Q as Quote service
    participant M as Multiplier store
    participant S as Quote store
    R->>Q: price from A to B
    Q->>M: multiplier for pickup cell
    M-->>Q: 1.8 computed 40 s ago
    Q->>S: save quote with 2 minute expiry
    Q-->>R: quote id and fare
    R->>Q: request ride with quote id
    Q->>S: load quote, check expiry
```

1. Drivers and riders send events; a stream partitioned by city keeps each city's events together.
2. A stream job counts supply and demand per cell in one-minute windows (tumbling or sliding).
3. The model converts the gap into a multiplier, smooths it over neighbouring cells and over time, and applies caps and overrides.
4. Results go to an in-memory store keyed by cell, and to history for audit and model training.
5. The quote service reads one key, computes the fare, saves the quote with an id and expiry, and returns it.
6. Failure path: if the stream lags or the store holds data older than a threshold, quotes fall back to a safe multiplier (1.0 or a decaying last value) and alerts fire.

## 6. Deep dives

### Deep dive 1: cells and neighbours

- Hexagon cells (such as H3) have equal-distance neighbours, which makes smoothing and "nearby supply" simple.
- Supply counts drivers who are free or finishing a trip within a few minutes in this cell or its ring of neighbours.
- Choose cell size per city density; too small is noisy, too large blurs hotspots.

<!-- anim: geohash-grid -->

### Deep dive 2: windows, late events and stability

- Event-time windows with a small allowed lateness; pings are frequent, so late ones can be dropped.
- Smooth over time (for example a moving average) so the price does not jump every minute.
- Hysteresis: require the gap to persist before raising, and lower gradually.

<!-- anim: stream-windows -->

### Deep dive 3: quotes, fairness and guardrails

- A quote locks the price for the rider; ride requests must cite a valid quote id.
- Caps per city and an emergency switch; disable surge automatically during declared emergencies where required.
- Every multiplier change is logged with its inputs for audit and complaints.
- Measure effects with experiments (completion rate, wait times, driver earnings).

<!-- anim: ab-calc -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Cron every minute]:::svc --> D1[(SQL counts)]:::db
    end
    subgraph X100[100x]
      K2[[Stream by city]]:::queue --> S2[Stream jobs per city]:::svc --> M2[(Sharded in-memory store)]:::cache
      Q2[Stateless quote tier]:::svc --> M2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Location ingest | Hundreds of thousands of pings per second | Partition by city, aggregate in stream, drop raw after use |
| Hot city partition | Big city at peak | Sub-partition by region within the city |
| Stale prices | Stream lag | Freshness timestamps, safe fallback, alerts |
| Quote store size | Many quotes per rider | Short TTL, in-memory store |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Per-minute batch per cell | Per-request computation | Stable, cheap, explainable |
| Locked quotes | Price at request time | Riders see what they pay |
| Smoothing | Raw multiplier | Avoids flicker and edge effects |

## 9. Senior signals

- Defines supply and demand precisely (opens versus requests; soon-free drivers).
- Uses windows over a partitioned stream and smoothing in space and time.
- Locks quotes with ids and expiry.
- Builds guardrails: caps, freshness fallback, audit, experiments.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify cells, freshness, quote behaviour |
| 5 to 10 | Estimate pings and cells |
| 10 to 15 | API and data |
| 15 to 25 | Stream aggregation to multipliers |
| 25 to 35 | Quotes and the read path |
| 35 to 45 | Stability, guardrails, failure, trade-offs |

**Common mistakes:** computing surge on every request from raw data; ignoring stale data; no quote lock; city-wide multipliers.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Raise prices | Per area | Plus quotes, caps, audit |
| Spatial model | City | Grid | Hex cells with neighbours |
| Aggregation | SQL query | Batch job | Windowed stream per city |
| Stability | None | Rounding | Smoothing in space and time, hysteresis |
| Quotes | None | Price shown | Quote id, expiry, honoured at request |
| Failure | Ignored | Retry | Freshness check, safe fallback |
| Guardrails | None | Cap | Caps, overrides, experiments, logs |

## 12. Concepts used

- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Caching](../../concepts/04-performance/caching.md)

## References

- H3 documentation. https://h3geo.org/docs/
