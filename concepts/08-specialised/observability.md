# Observability and tracing

> Module 8: Specialised systems and operations · Depth: standard · Used in: every production system; metrics monitoring problem, distributed tracing problem, logging pipeline, SLO and alerting discussions

**In one line:** observability is being able to answer "what is wrong, where and why?" from the outside of a running system, using metrics (how much, how fast), logs (what happened) and traces (where the time went across services), tied together by shared ids and judged against SLOs.

<!-- anim: trace-waterfall -->

## 1. The problem it solves

In a single server, you could log in and look. In a system of 200 services on 5,000 containers that come and go, a user's checkout touches 15 services, and "checkout is slow" could be any one of them, the network, a database, or a third party. Without good signals, incidents last hours while engineers guess. Observability makes the system explain itself: alerts fire on what users feel, dashboards point to the failing component, and traces show the exact slow hop.

## 2. Intuition

A hospital patient. Metrics are the vital signs monitor (heart rate, blood pressure), cheap and continuous, telling you something is wrong. Logs are the nurse's notes, detailed records of individual events. A trace is following one blood sample through every lab it visits, with timestamps, to find out why results took six hours. And an SLO is the agreed standard of care: "95% of results within two hours".

## 3. How it works

### The three signals

| Signal | What it is | Strengths | Costs and limits | Tools |
| --- | --- | --- | --- | --- |
| Metrics | Numbers aggregated over time: counters, gauges, histograms, with labels | Cheap, fast to query, great for alerts and trends | No per-request detail; high-cardinality labels are expensive | Prometheus, Datadog, CloudWatch, [time-series stores](../07-storage/time-series.md) |
| Logs | Timestamped event records, ideally structured JSON | Full detail for debugging | Volume and cost; need sampling and retention rules | Elasticsearch/OpenSearch, Loki, Splunk, ClickHouse |
| Traces | A tree of spans for one request across services, each with timing and attributes | Shows where time goes and which hop failed | Usually sampled; needs context propagation in every service | Jaeger, Zipkin, Tempo, Honeycomb, vendor APMs |

**OpenTelemetry** is the standard way to produce all three: one SDK per language, a common data model, and a collector that sends data to any backend.

### What to measure

- **RED for request-driven services:** Rate (requests per second), Errors (failure rate), Duration (latency distribution: p50, p95, p99).
- **USE for resources:** Utilisation, Saturation (queue length, waiting), Errors, for CPUs, disks, connection pools, thread pools.
- **The four golden signals** (Google SRE): latency, traffic, errors, saturation.
- Use **histograms**, not averages: an average of 100 ms can hide a p99 of 3 seconds.

### Tracing mechanics

1. The first service creates a **trace id** and a root span.
2. Every outgoing call carries the context in a header (W3C `traceparent`: trace id plus parent span id).
3. Each service creates child spans for its work (handler, database query, cache call) and reports them asynchronously.
4. A collector assembles spans into a trace. **Sampling** keeps costs down: head-based (decide at the start, say 1%) or tail-based (keep every slow or failed trace, decided after it finishes).
5. Put the trace id into every log line, so you can jump from a slow trace to its logs, and attach exemplars (example trace ids) to metrics.

### SLIs, SLOs and error budgets

- **SLI (indicator):** a measured ratio of good events, such as "share of checkout requests that succeed in under 500 ms".
- **SLO (objective):** the target, such as 99.9% over 30 days.
- **Error budget:** 100% minus the SLO. 99.9% allows about 43 minutes of bad time per 30 days. When the budget is spent, slow down risky releases.
- **Alert on symptoms, not causes:** page a human when the error budget is burning fast (burn-rate alerts), not when one server's CPU is high.

### Diagram

```mermaid
flowchart TB
    S1[Service A<br/>OpenTelemetry SDK]:::svc --> COL[OTel collectors<br/>batch, sample, enrich]:::edge
    S2[Service B<br/>OpenTelemetry SDK]:::svc --> COL
    S3[Service C<br/>OpenTelemetry SDK]:::svc --> COL
    COL -->|metrics| TSDB[(Metrics store)]:::db
    COL -->|logs| LOGS[(Log store)]:::db
    COL -->|traces, tail sampled| TR[(Trace store)]:::db
    TSDB --> AL[Alerting on SLO burn rate]:::bad --> ONC[On-call engineer]:::client
    TSDB --> DASH[Dashboards]:::client
    LOGS --> DASH
    TR --> DASH
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Workflow: from alert to root cause

1. A burn-rate alert fires: checkout success under 500 ms dropped from 99.95% to 97% in 10 minutes.
2. The service dashboard (RED) shows latency up, errors flat. Breakdown by endpoint: only `POST /checkout`.
3. An exemplar or a trace search for slow checkouts shows the `payment.charge` span taking 900 ms instead of 120 ms, specifically the call to the external provider.
4. Logs for those trace ids show provider timeouts in one region.
5. Mitigation: route to the backup provider and lower the timeout; the error budget stops burning. Follow up with a blameless postmortem.

## 4. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Head vs tail sampling | Head is cheap and simple but may drop the rare slow trace; tail keeps all interesting traces but needs a buffering tier |
| Logs vs metrics for counts | Counting from logs is flexible but expensive at volume; emit metrics for anything you alert on |
| Structured vs free-text logs | Structured (JSON with fields) can be queried and aggregated; free text is cheap to write but hard to use |
| Self-hosted vs vendor | Self-hosted (Prometheus, Grafana, Loki, Tempo) is cheaper at scale but needs a team; vendors are faster to adopt but costly at high volume |
| Cardinality | Labels like user id give detail but explode metric storage; keep them in traces and logs |

## 5. In the interview

**When to bring it up:** at the end of any design ("how would you operate this?"), or when asked about reliability, debugging or SLAs. Name two or three key SLIs for the system, how you'd alert, and how you'd trace across services.

**30-second explanation:** "Every service uses OpenTelemetry. We track RED metrics per endpoint with histograms, and our SLO is 99.9% of feed requests served under 300 ms. Alerts page on fast error-budget burn, not on CPU. Requests carry a W3C trace context; we tail-sample to keep all errors and slow traces plus 1% of the rest. Trace ids appear in every log line, so we can go from an alert to the slow span to its logs in a couple of clicks."

**Follow-ups interviewers ask:**

- What do you alert on? (User-facing SLO burn, plus saturation signals that predict trouble, like queue lag.)
- Why not average latency? (Hides the tail; use percentiles from histograms.)
- How do you keep observability costs under control? (Sampling, retention tiers, dropping debug logs, limiting label cardinality.)

## 6. Practice

<details><summary>Q1. Define two SLIs and SLOs for a ride-sharing app's matching service.</summary>

Availability SLI: share of ride requests that receive a match result (driver found or "no drivers" answer) without a server error; SLO 99.9% over 30 days. Latency SLI: share of ride requests that get that result within 5 seconds; SLO 99% over 30 days. Measure at the API gateway, as close to the user as possible. Alert when the burn rate means the monthly budget would be used up within a few hours. "Drivers available" is a business metric to watch, but not part of the reliability SLO.

</details>

<details><summary>Q2. Your metrics show p99 latency for an API went from 200 ms to 2 s, but average latency barely moved. How do you find the cause?</summary>

The average is dominated by fast requests, so a small slow subset barely moves it. Break the p99 down by endpoint, region, instance and status code to see if it's concentrated (one bad host, one endpoint, one tenant). Pull traces for requests slower than 1 s (tail sampling or exemplars) and compare their spans with normal ones to see which hop grew: a database query, a lock wait, a downstream call, garbage collection. Then use the trace ids to read the matching logs. Common culprits: one unhealthy instance, a cache miss path, a slow query plan for some inputs, or retries after timeouts.

</details>

## 7. Related

- Concepts: [Time-series storage](../07-storage/time-series.md), [Circuit breaker, retries and bulkheads](../06-transactions-resilience/circuit-breaker.md), [Stream processing](../05-async-events/stream-processing.md), [Multi-region and disaster recovery](multi-region.md)
- Problems: metrics monitoring and alerting, distributed logging, distributed tracing

## References

- Sigelman et al., "Dapper, a Large-Scale Distributed Systems Tracing Infrastructure", Google Technical Report, 2010. https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/
- Google SRE Book, chapter 6, "Monitoring Distributed Systems". https://sre.google/sre-book/monitoring-distributed-systems/
- Google SRE Workbook, "Alerting on SLOs". https://sre.google/workbook/alerting-on-slos/
- OpenTelemetry documentation, "Observability primer". https://opentelemetry.io/docs/concepts/observability-primer/
- W3C, "Trace Context". https://www.w3.org/TR/trace-context/
