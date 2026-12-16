# Design live likes on a live stream

> Tier: More problems · Difficulty: medium · Concepts: [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [message queues](../../concepts/05-async-events/message-queues.md)

**In one line:** let millions of viewers of a live video tap a heart and see a running total and a stream of floating hearts from everyone, in near real time, without the counter or the broadcast melting down.

<!-- anim: ll-agg -->

## 1. Clarify requirements

**Functional**

- Viewers tap to like (many times); reactions may have types (heart, laugh, wow).
- Everyone sees an approximately live total and an animation that reflects how much activity there is.
- The broadcaster sees counts over time; totals are kept after the stream.

**Non-functional**

- A big stream: 5M concurrent viewers, peaks of 1M taps per second.
- Visible to others within about 1 to 2 seconds.
- The final total must be accurate (within a tiny margin); live display can be approximate.
- Taps must never slow down video or chat.

**Out of scope:** comments (see [live comments](../arch75/live-comments.md)), video delivery.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Taps | 1M per second at peak | Too many for one counter or per-tap broadcast |
| Naive broadcast | 1M taps × 5M viewers | 5 trillion messages per second: impossible |
| Edge aggregation | 100 edges × 2 flushes per second | 200 counter updates per second |
| Aggregated broadcast | 5M viewers × 2 updates per second | 10M small pushes per second across the edge fleet |
| Message size | Counts per reaction type | Under 100 bytes |

<!-- anim: est-calc -->

## 3. API design

```text
Client -> server (existing WebSocket, fire and forget):
{type: "react", stream_id, reaction: "heart", count: 3}     (client batches its own taps every 250 ms)
Server -> client:
{type: "reactions", stream_id, totals: {heart: 8100000, laugh: 210000}, rate: {heart: 412000}, window_ms: 500}
HTTP:
GET /v1/streams/{id}/reactions/summary     -> totals and per-minute series (after or during the stream)
```

## 4. Data model

```mermaid
erDiagram
    STREAM_TOTAL {
        string stream_id PK
        string reaction PK
        bigint total
        timestamp updated_at
    }
    STREAM_SERIES {
        string stream_id PK
        timestamp minute PK
        string reaction PK
        bigint count
    }
    USER_LIMIT {
        string user_id PK
        string stream_id PK
        int taps_this_minute
    }
```

## 5. High-level design

```mermaid
flowchart TB
    V[Viewers]:::client --> E[Edge gateways<br/>WebSockets, per-stream local counters]:::edge
    E -->|flush every 500 ms| K[[Reaction stream<br/>partitioned by stream id]]:::queue
    K --> AG[Aggregator per stream<br/>sum, rate, persist]:::svc
    AG --> RC[(Totals in memory store)]:::cache
    AG --> TS[(Per-minute series)]:::db
    AG --> PS[[Pub/sub topic per stream]]:::queue
    PS --> E
    E --> V
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ll-flow -->

### One aggregation window

```mermaid
sequenceDiagram
    participant V as Viewers
    participant E as Edge
    participant A as Aggregator
    participant P as Pub sub
    V->>E: react heart count 3
    V->>E: react heart count 1
    E->>E: add to local counter for stream 42
    E->>A: flush heart plus 1830
    A->>A: sum all edges, update total and rate
    A->>P: totals and rate for stream 42
    P->>E: deliver to subscribed edges
    E->>V: one update per viewer
```

1. The app shows the viewer's own heart immediately and batches taps for a quarter second.
2. Edge gateways sum reactions per stream and flush one count per window into a partitioned stream.
3. A per-stream aggregator (one partition owner) adds counts, computes the current rate, persists totals periodically and publishes one update per window.
4. Edges subscribed to that stream fan the update out to their local viewers.
5. Clients animate a capped number of hearts scaled to the rate, and show the total.
6. Failure path: if an aggregator restarts, it resumes from the stream's committed offset and the last persisted total; if an edge dies, its last unflushed half second of taps is lost, which is acceptable.

## 6. Deep dives

### Deep dive 1: hierarchical aggregation

- Aggregate on the client (batch taps), on the edge (per stream per window), then centrally. Each level cuts volume by orders of magnitude.
- Window size trades freshness for load; 250 ms to 1 s feels live.
- For extremely hot streams, add a middle tier (regional aggregators) so the central aggregator receives tens of messages per window, not hundreds.

<!-- anim: stream-windows -->

### Deep dive 2: counting correctly enough

- Live display is approximate; the persisted total must not double count. Persist (offset, total) together, so replays after a crash do not add counts twice.
- Sharded counters (several keys per stream summed on read) avoid a single hot key if writes go straight to a store.
- Abuse: cap taps per user per second at the edge; bots generating likes are filtered before aggregation.

<!-- anim: exactly-once -->

### Deep dive 3: fan-out without overload

- One update per window per viewer, regardless of tap volume.
- Edges subscribe to a stream's topic only if they have viewers of it; the pub/sub layer fans out to hundreds of edges, edges to their thousands of connections.
- Under pressure, edges drop intermediate updates (only the latest total matters) rather than queueing them: a natural backpressure valve.
- Reactions are lower priority than chat and video control messages on the same connection.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      V1[Viewers]:::client --> S1[Server: INCR per tap, broadcast per tap]:::svc --> R1[(Counter)]:::cache
    end
    subgraph X100[100x]
      V2[Viewers batching taps]:::client --> E2[Edges aggregating]:::edge --> RA[Regional aggregators]:::svc --> A2[Stream aggregator]:::svc
      A2 --> P2[[Pub/sub]]:::queue --> E2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Counter hot key | Every tap is a write | Edge aggregation, sharded counters |
| Broadcast volume | Per-tap fan-out | One update per window per viewer |
| Slow clients | Mobile networks | Drop stale updates, keep latest only |
| Aggregator hotspot | One mega stream | Regional pre-aggregation |
| Bots | Fake engagement | Per-user caps at the edge |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Approximate live, exact final | Exact live counts | Cost; nobody can perceive the difference live |
| Windowed aggregation | Per-tap events | Orders of magnitude less traffic |
| Drop intermediate updates | Queue all | Only the latest total matters |
| Sampled heart animation | Render every tap | Visual meaning without the load |

## 9. Senior signals

- Computes the naive fan-out and rejects it with numbers.
- Aggregates hierarchically on client, edge and centre.
- Separates live approximate display from exact persisted totals.
- Uses "latest value wins" to shed load under pressure.
- Limits abuse at the edge.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify accuracy, latency, reaction types |
| 5 to 10 | Estimate taps and naive fan-out |
| 10 to 15 | API and data model |
| 15 to 25 | Aggregation pipeline |
| 25 to 35 | Fan-out and backpressure |
| 35 to 45 | Correctness, abuse, scaling, trade-offs |

**Common mistakes:** a database increment per tap; broadcasting each tap; treating the live number as needing strong consistency; no rate limit per user.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Count likes | Plus live display | Plus accuracy split, latency, scale |
| Estimation | None | Taps per second | Naive versus aggregated fan-out numbers |
| Ingest | Per-tap write | Queue | Client, edge and central aggregation |
| Counting | Single counter | Sharded | Exact persisted totals with offsets |
| Fan-out | Per tap | Per window | Per window, subscriptions, drop stale |
| Abuse | Ignored | Auth | Per-user caps, bot filtering |
| Resilience | Ignored | Retries | Replay from offsets, acceptable loss defined |

## 12. Concepts used

- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)

## References

- Redis documentation, "INCRBY". https://redis.io/docs/latest/commands/incrby/
