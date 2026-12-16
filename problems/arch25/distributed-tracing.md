# Design a distributed tracing system

> Tier: Arch 25 · Difficulty: medium · Concepts: [observability](../../concepts/08-specialised/observability.md), [Kafka](../../concepts/05-async-events/kafka.md), [time-series data](../../concepts/07-storage/time-series.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md)

**In one line:** build Jaeger, Zipkin or a Datadog-APM-like system that follows each request across hundreds of microservices, records where the time went, and lets engineers find the slow or failing call in seconds, without slowing the services down.

<!-- anim: dt-flow -->

## 1. Clarify requirements

**Functional**

- Instrument services (SDKs, auto-instrumentation) to create spans with timing, attributes and errors.
- Propagate trace context across HTTP, gRPC and message queues.
- Store traces; search by service, operation, duration, status, tags, and time range; view a trace as a waterfall.
- Derived views: service dependency map, latency percentiles per endpoint, links from metrics and logs to traces.

**Non-functional**

- Scale: 1,000 services, 2M requests per second, about 20 spans per request before sampling.
- Overhead on services: under 1% CPU, no added request latency; tracing failures never break requests.
- Traces searchable within a minute; retained 7 to 15 days.
- Losing a small share of spans is acceptable; losing error traces is not.

**Out of scope:** metrics and log pipelines (mention correlation), profiling.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Raw spans | 2M requests × 20 spans | 40M spans per second |
| Raw volume | 40M × 500 B | 20 GB/s: far too much to keep |
| After sampling | Keep about 1% normal + all errors and slow | About 0.5M spans per second |
| Storage | 0.5M × 500 B × 86,400 × 10 days | About 2 PB raw, about 400 TB compressed |
| Tail-sampling buffer | 20 GB/s × 30 s window | About 600 GB of memory across collectors |

<!-- anim: dt-sampling -->

Sampling is the central design decision: it sets cost, and it decides whether the traces you need exist when you need them.

## 3. API design

```text
# In-process SDK (OpenTelemetry style)
span = tracer.start_span("GET /orders", parent=ctx, attributes={...})
span.set_status(ERROR); span.end()
inject(ctx, headers)  /  extract(headers) -> ctx       # traceparent header

# Export (OTLP over gRPC), app -> agent -> collector
Export(ResourceSpans[])  -> ok | retry_after

# Query API
GET /api/traces/{trace_id}
GET /api/traces?service=checkout&operation=POST%20/pay&min_duration=2s&status=error&start=…&end=…
GET /api/dependencies?start=…&end=…
```

## 4. Data model

```mermaid
erDiagram
    SPAN {
        string trace_id PK "128-bit"
        string span_id PK "64-bit"
        string parent_span_id
        string service
        string operation
        bigint start_unix_nano
        bigint duration_nano
        string status
        json attributes
        json events
    }
    TRACE_INDEX {
        string service PK
        string operation PK
        bigint start_bucket PK
        bigint duration_nano
        string trace_id
        bool error
    }
    DEPENDENCY_EDGE {
        string parent_service PK
        string child_service PK
        bigint day PK
        bigint call_count
        bigint error_count
    }
    SPAN }o--|| TRACE_INDEX : found_by
```

- Spans are stored grouped by `trace_id` (a wide-column store, or columnar files in object storage), so loading a whole trace is one partition read.
- A separate index maps (service, operation, time bucket, duration, error, tags) to trace ids for search.
- Aggregates (dependency edges, per-endpoint latency histograms) are computed from the stream before sampling, so they stay accurate.

## 5. High-level design

```mermaid
flowchart TB
    S1[Service A + SDK]:::svc --> AG1[Agent on host<br/>batch, compress, drop if full]:::edge
    S2[Service B + SDK]:::svc --> AG1
    AG1 --> LB[Collector load balancer<br/>route by trace id]:::edge
    LB --> C1[Collectors<br/>tail-sampling buffers]:::svc
    C1 --> K[[Span stream<br/>partitioned by trace id]]:::queue
    K --> W[Writers]:::svc --> ST[(Trace store<br/>by trace id, TTL)]:::db
    W --> IX[(Search index)]:::db
    C1 -.all spans, pre-sampling.-> AGG[Stream aggregation<br/>RED metrics, dependency map]:::svc
    AGG --> TS[(Metrics store)]:::db
    UI[Trace UI and query API]:::client --> ST
    UI --> IX
    UI --> TS
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Span ingestion

```mermaid
sequenceDiagram
    participant A as App SDK
    participant G as Host agent
    participant C as Collector
    participant K as Span stream
    participant S as Trace store
    A->>A: end span, put in bounded buffer
    A--)G: export batch (async, drop if full)
    G->>C: batch routed by trace id
    C->>C: hold spans until trace is quiet for 30 s
    C->>C: keep if error, slow, or sampled
    C->>K: kept spans
    K->>S: write grouped by trace id and index
```

1. SDKs create spans and propagate context; finished spans go into a bounded in-memory buffer and are exported asynchronously.
2. A host agent batches and forwards to collectors, routed by trace id so all spans of a trace meet in one collector.
3. Collectors compute aggregates from every span, then apply tail sampling: buffer each trace briefly and keep errors, slow traces and a random sample.
4. Kept spans flow through a durable stream to writers that store them by trace id and update the search index.
5. Failure path: if collectors or storage fall behind, agents and SDKs drop spans (and count the drops) rather than block applications; the stream absorbs short storage outages.

## 6. Deep dives

### Deep dive 1: context propagation and instrumentation

- The W3C `traceparent` header carries trace id, parent span id and a sampled flag; `tracestate` and baggage carry extras.
- Auto-instrumentation wraps HTTP servers and clients, gRPC, database drivers and queue clients, so most spans appear without code changes.
- Queues and async work: put the context in message headers; the consumer's span links to the producer's.
- Clock skew between hosts makes child spans look like they started before parents; the UI adjusts using parent-child causality.

<!-- anim: trace-waterfall -->

### Deep dive 2: sampling

| Strategy | Decided | Keeps errors? | Cost |
| --- | --- | --- | --- |
| Head, probabilistic | At the first service | Only by luck | Cheapest, consistent across services |
| Rate-limited head | At the first service, per endpoint | Only by luck | Guarantees rare endpoints are seen |
| Tail-based | After the trace completes | Yes, all of them | Memory to buffer every trace, routing by trace id |
| Adaptive | Rates adjusted by a controller | Depends | Keeps volume within budget as traffic changes |

A common mix: head sampling at a high rate (say 10%) to cut volume cheaply, then tail sampling on that to keep interesting traces.

### Deep dive 3: storage and query

- Write-heavy, read-rarely: append-only columnar files in object storage (as in Grafana Tempo) or a wide-column store keyed by trace id are both cheap.
- Search: either a full tag index (expensive) or a small index plus scanning compressed blocks in parallel (cheaper, slower search).
- Retention by TTL; keep longer only for traces linked from incidents.
- Metrics from spans (rate, errors, duration per endpoint) are computed before sampling and power dashboards; exemplars link a latency spike straight to a trace.

<!-- anim: ts-compress -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      S1[Services]:::svc --> J1[One Jaeger with Elasticsearch]:::db
    end
    subgraph X100[100x]
      S2[Services + agents]:::svc --> C2[Collector fleet, tail sampling]:::svc
      C2 --> K2[[Kafka by trace id]]:::queue --> O2[(Object storage blocks + small index)]:::db
      C2 --> M2[(Span-derived metrics)]:::db
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Raw span volume | Tens of millions per second | Head plus tail sampling, aggregates before sampling |
| App overhead | Synchronous export | Async bounded buffers, drop on overflow |
| Tail-sampling memory | Long traces, high volume | Shorter decision window, pre-sampling at head |
| Search index cost | Indexing every tag | Index few fields, scan compressed blocks |
| Cardinality | Unique ids as tag values | Limits and allow-lists for indexed attributes |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Tail sampling for errors and slow traces | Head sampling only | The traces you need are the rare ones |
| Drop spans under pressure | Block or retry forever | Observability must never hurt production |
| Store by trace id in cheap storage | Index everything in a search engine | Cost at petabyte scale |
| Metrics from all spans before sampling | Metrics from sampled traces | Accurate rates and percentiles |
| Route by trace id to collectors | Random collector | Tail sampling needs the whole trace in one place |

## 9. Senior signals

- Starts from volume and makes sampling the main design choice.
- Explains head vs tail sampling and how to keep errors.
- Guarantees no impact on the services: async, bounded, droppable.
- Routes by trace id so traces can be assembled and sampled.
- Derives metrics and dependency maps before sampling and links metrics to traces.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify instrumentation scope, scale, retention, overhead |
| 5 to 10 | Estimate span volume and storage, show sampling is required |
| 10 to 15 | Span model and context propagation |
| 15 to 25 | Pipeline: SDK, agent, collectors, stream, store |
| 25 to 33 | Sampling strategies |
| 33 to 40 | Storage and search |
| 40 to 45 | Metrics from spans, failure modes, trade-offs |

**Common mistakes:** storing every span; synchronous export from the app; random routing that breaks tail sampling; indexing every attribute.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show traces | Plus search | Plus overhead limit, retention, scale |
| Estimation | None | Spans per second | Volume, storage, buffer memory |
| Propagation | Ignored | Header | W3C context, queues, async links |
| Pipeline | Direct to DB | Collector | Agent, routed collectors, stream, backpressure |
| Sampling | None | Head | Head plus tail with error retention |
| Storage and query | Any DB | Indexed store | Trace-id layout, limited index, TTL |
| Derived data | Ignored | Dependency map | Pre-sampling metrics, exemplars |

## 12. Concepts used

- [Observability](../../concepts/08-specialised/observability.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Time-series data](../../concepts/07-storage/time-series.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)

## References

- Sigelman et al., "Dapper, a Large-Scale Distributed Systems Tracing Infrastructure", Google 2010. https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/
- W3C, "Trace Context". https://www.w3.org/TR/trace-context/
- OpenTelemetry documentation, "Sampling". https://opentelemetry.io/docs/concepts/sampling/
- Grafana Tempo documentation, "Architecture". https://grafana.com/docs/tempo/latest/operations/architecture/
