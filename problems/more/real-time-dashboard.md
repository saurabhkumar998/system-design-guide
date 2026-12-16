# Design a real-time business dashboard

> Tier: More problems · Difficulty: medium · Concepts: [stream processing](../../concepts/05-async-events/stream-processing.md), [real-time delivery](../../concepts/08-specialised/realtime-delivery.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [caching](../../concepts/04-performance/caching.md), [Kafka](../../concepts/05-async-events/kafka.md)

**In one line:** show live business numbers (orders per minute, revenue by city, failed payments) on dashboards watched by thousands of people, updating within a few seconds, without hammering production databases.

<!-- anim: rd-load -->

## 1. Clarify requirements

**Functional**

- Widgets: counters, time-series charts for the last few hours, top-N tables, maps.
- Filters (region, product line) and time ranges up to 24 hours live; older data from the warehouse.
- Thousands of concurrent viewers, including a wall screen in every office.
- Threshold highlights (payment failures above 2%).

**Non-functional**

- Event-to-screen latency under 5 seconds.
- No load on transactional databases.
- Numbers must agree with the warehouse the next day (within a small, explained difference).

**Out of scope:** ad-hoc exploration (warehouse tools), alert paging.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Events | Orders, payments, sessions: 50K per second | Stream processing, partitioned by key |
| Distinct widgets | 300 queries across all dashboards | Compute each once |
| Viewers | 10K × 12 widgets ÷ 5 s refresh | 24K pushes per second, cheap over websockets |
| Live state | 300 widgets × 24 h × per-minute points | Small: a few MB |

<!-- anim: est-calc -->

## 3. API design

```text
GET /v1/dashboards/{id}                      -> layout and widget definitions
WS  /v1/live  subscribe {widget_ids, filters} -> snapshot, then deltas {widget_id, version, points}
GET /v1/widgets/{id}/history?from=...        -> served from warehouse for older ranges
```

## 4. Data model

```mermaid
erDiagram
    WIDGET {
        string widget_id PK
        string query "stream aggregation definition"
        string filters
    }
    WINDOW_VALUE {
        string widget_id PK
        string group_key PK
        timestamp window_start PK
        float value
        int version
    }
    SUBSCRIPTION {
        string connection_id PK
        string widget_id PK
        int last_version
    }
    WIDGET ||--o{ WINDOW_VALUE : produces
    WIDGET ||--o{ SUBSCRIPTION : watched_by
```

## 5. High-level design

```mermaid
flowchart TB
    SV[Services]:::client --> K[[Business event stream]]:::queue
    DB[(Production DBs)]:::db --> CDC[Change data capture]:::svc --> K
    K --> SP[Stream jobs: windowed aggregates per widget]:::svc --> ST[(Serving store: latest windows)]:::cache
    ST --> PB[[Change notifications per widget]]:::queue --> GW[Push gateways]:::svc --> UI[Dashboards]:::client
    K --> WH[(Warehouse)]:::db --> UI
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: rd-flow -->

### Opening a dashboard

```mermaid
sequenceDiagram
    participant U as Viewer
    participant G as Push gateway
    participant S as Serving store
    U->>G: subscribe to 12 widgets
    G->>S: latest windows for each widget
    S-->>G: snapshot with versions
    G-->>U: snapshot
    S->>G: widget 4 changed, version 812
    G-->>U: delta for widget 4
```

1. Business events come from services directly or from database change capture, so dashboards never query production databases.
2. Stream jobs maintain windowed aggregates for each distinct widget query (per minute, per group).
3. Results go to a serving store with versions; changes are published per widget.
4. Push gateways hold websocket connections, send a snapshot on subscribe and deltas after, coalescing to a few updates per second.
5. Ranges beyond 24 hours are read from the warehouse.
6. Failure path: if a stream job restarts, it resumes from checkpoints; viewers see the last values with a "delayed" badge if freshness exceeds a threshold. If a gateway dies, clients reconnect to another and resume from their last version.

## 6. Deep dives

### Deep dive 1: windows and late events

- Event-time windows with a few seconds of allowed lateness; late events update past windows and bump the version.
- Watermarks decide when a window is final.

<!-- anim: stream-windows -->

### Deep dive 2: fan-out to viewers

- Viewers subscribe to widget topics; the gateway sends each change once per connection.
- Coalescing: if a widget changes 50 times a second, send the latest at most every 200 ms.

<!-- anim: ws-fanout -->

### Deep dive 3: agreeing with the warehouse

- The same event stream feeds both; definitions (what counts as an order) live in one shared place.
- Differences come from late or corrected events; the warehouse is the final truth, and the dashboard says "live estimate".

<!-- anim: exactly-once -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Dashboards poll]:::client --> D1[(Production DB)]:::db
    end
    subgraph X100[100x]
      K2[[Events]]:::queue --> S2[Stream jobs]:::svc --> C2[(Serving store)]:::cache --> G2[Push gateways]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Production DB load | Dashboards poll it | Events and CDC into a stream |
| Query load | Many viewers | Compute per distinct widget once, push |
| Hot widgets | Company-wide wall screens | Coalescing, gateway fan-out |
| Ad-hoc filters | Many combinations | Precompute common groups, send others to the warehouse |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Push | Poll | Load independent of viewers, lower latency |
| Precomputed widgets | Arbitrary live queries | Predictable cost |
| Live estimate plus warehouse truth | One system | Each optimised for its job |

## 9. Senior signals

- Keeps dashboards off transactional databases.
- Computes once per distinct query and pushes deltas.
- Handles late events and versions.
- Explains how live numbers reconcile with the warehouse.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify widgets, freshness, viewers |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Event sources and stream aggregation |
| 25 to 35 | Serving and push fan-out |
| 35 to 45 | Late data, reconciliation, trade-offs |

**Common mistakes:** dashboards polling the production database; one query per viewer; ignoring late events.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show numbers | Plus freshness | Plus viewers, history, correctness |
| Sources | Query prod DB | Replica | Events and CDC |
| Aggregation | On read | Batch | Stream windows per widget |
| Delivery | Polling | Long polling | Websockets, snapshot plus deltas |
| Fan-out | Per viewer queries | Cache | Compute once, coalesce, gateways |
| Correctness | Ignored | Late data | Versions, watermarks, warehouse reconciliation |
| Failure | Ignored | Restart | Checkpoints, resume by version, stale badges |

## 12. Concepts used

- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
