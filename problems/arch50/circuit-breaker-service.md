# Design a circuit breaker and resilience platform

> Tier: Arch 50 · Difficulty: medium · Concepts: [circuit breaker](../../concepts/06-transactions-resilience/circuit-breaker.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md), [proxies](../../concepts/04-performance/proxies.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** give every service in a company of hundreds of microservices consistent timeouts, retries, circuit breakers, bulkheads and load shedding, configured centrally, enforced locally, and visible on one dashboard, so one failing dependency can't cascade into an outage.

<!-- anim: cbs-flow -->

## 1. Clarify requirements

**Functional**

- Per-destination (and per-route) policies: timeout, retry count and budget, circuit breaker thresholds and cool-down, concurrency limits (bulkheads), fallback behaviour.
- Breaker state machine: closed, open, half-open with probe requests.
- Outlier detection: eject a single bad instance before tripping the whole destination.
- Central configuration with safe rollout; fleet-wide view of breaker states and decisions.
- Manual overrides: force open (kill switch) or force closed.

**Non-functional**

- No network hop on the request path for decisions: overhead under 1 ms.
- Works for 500 services, 50k instances, 1M requests per second.
- Config changes apply in seconds; control plane outage must not change data-plane behaviour (static stability).

**Out of scope:** the services' business fallbacks (they choose what to return), full service mesh features (mTLS, routing) beyond resilience.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Decisions | 1M requests per second, each checked locally | Must be in-process or sidecar, microseconds each |
| Breaker instances | 50k instances × about 20 destinations | 1M independent local state machines |
| Config | 500 services × 20 policies × 1 KB | 10 MB, pushed to every node |
| Telemetry | 1M instances' state changes and counters every 10 s | About 100k metric points per second |
| Error budget | Retries at most 10% of traffic | Caps extra load during incidents |

<!-- anim: cbs-bulkhead -->

## 3. API design

```yaml
# Policy, declared by the calling team (stored in Git, applied by the control plane)
destination: inventory
routes:
  - match: "GET /stock/*"
    timeout_ms: 300
    retries: {max: 2, on: [connect-failure, 503], budget_percent: 10, backoff: "25ms * 2^n + jitter"}
    circuit_breaker: {window: 20 requests or 10 s, error_rate: 50%, min_requests: 20, open_for: 30s, half_open_probes: 5}
    max_concurrent: 50          # bulkhead
    outlier_detection: {consecutive_5xx: 5, eject_for: 30s, max_ejected: 30%}
    fallback: "cached-stock"
```

```text
GET  /v1/breakers?service=orders          -> current states reported by instances
POST /v1/overrides {destination, state: forced_open, ttl: 15m, reason}
```

## 4. Data model

```mermaid
erDiagram
    POLICY {
        string caller PK
        string destination PK
        string route PK
        json settings
        int config_version
    }
    BREAKER_STATE {
        string instance_id PK
        string destination PK
        string state "closed, open, half_open"
        float error_rate
        timestamp changed_at
    }
    OVERRIDE {
        string destination PK
        string forced_state
        timestamp expires_at
        string reason
    }
    POLICY ||--o{ BREAKER_STATE : governs
```

Breaker state is **local** to each calling instance and kept in memory; it is reported to the control plane only for visibility. Policies and overrides flow the other way.

## 5. High-level design

```mermaid
flowchart TB
    GIT[(Policies in Git)]:::db --> CP[Control plane<br/>validate, version, canary rollout]:::svc
    CP -.push xDS or config.-> SC1[Sidecar or library in Orders]:::edge
    CP -.push.-> SC2[Sidecar or library in Checkout]:::edge
    O[Orders service]:::svc --> SC1
    SC1 -->|timeouts, retries, breaker, bulkhead| INV[Inventory instances]:::svc
    C[Checkout service]:::svc --> SC2 --> PAY[Payments instances]:::svc
    SC1 -.state changes, counters.-> TEL[[Telemetry pipeline]]:::queue
    SC2 -.-> TEL
    TEL --> DASH[Fleet dashboard + alerts]:::client
    OPS[On-call overrides]:::client --> CP
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### A call through the resilience layer

```mermaid
sequenceDiagram
    participant A as Caller
    participant S as Sidecar
    participant D as Destination
    A->>S: GET stock 9
    S->>S: breaker closed? bulkhead has room?
    S->>D: request, timeout 300 ms
    D-->>S: 503
    S->>S: record failure, retry budget available
    S->>D: retry on another instance after backoff
    D-->>S: 200
    S-->>A: 200
    Note over S: if error rate passes threshold, open and fail fast
```

1. Teams declare policies in Git; the control plane validates and pushes them to sidecars (or in-process libraries) with canary rollout.
2. On each call, the local layer checks the breaker and bulkhead, applies the timeout, and retries within budget on another instance.
3. Outcomes update rolling counters; thresholds trip outlier ejection for a bad instance, or the breaker for the whole destination.
4. State changes and counters stream to a telemetry pipeline for dashboards and alerts.
5. Failure path: if the control plane is down, sidecars keep their last config and keep enforcing it; if the telemetry pipeline is down, decisions are unaffected (counters are dropped, not blocked on).

## 6. Deep dives

### Deep dive 1: the breaker state machine done well

<!-- anim: breaker-sim -->

- Rolling windows (count-based or time-based buckets) with a minimum request count, so three failures out of four requests at night don't trip it.
- Count what indicates dependency health: timeouts, connection errors, 5xx, not 4xx caused by the caller.
- Half-open lets a few probes through; success closes, failure re-opens with growing cool-down.
- Local vs shared state: local breakers react independently and need no coordination; a shared breaker reacts faster fleet-wide but adds a dependency. Local is the usual choice, with outlier detection to catch single bad instances.

### Deep dive 2: retries without storms

<!-- anim: retry-storm -->

- Retries multiply load exactly when a service is struggling. With three layers each retrying three times, one failure becomes 27 calls.
- Rules: retry only idempotent requests or connect failures; exponential backoff with jitter; a **retry budget** (retries at most 10% of requests); retry at one layer only (usually the edge or the immediate caller).
- Deadlines propagate: pass the remaining time budget downstream so no one works on a request the user has already given up on.

### Deep dive 3: bulkheads, shedding and adaptive limits

<!-- anim: shed-sim -->

- Bulkheads: separate connection pools or concurrency limits per dependency, so a slow one can only exhaust its own share.
- Load shedding at the receiver: reject early (429/503) when queue time or concurrency is high, preferring low-priority traffic.
- Adaptive concurrency limits (like TCP congestion control): raise the limit while latency is fine, cut it when latency rises; no hand-tuned numbers.
- Test it: chaos experiments that inject latency and errors in production-like environments to prove the policies work.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      S1[Each team uses its own library and settings]:::svc
    end
    subgraph X100[100x]
      G2[(Policies in Git)]:::db --> C2[Control plane with canary]:::svc --> M2[Sidecars or shared library everywhere]:::edge
      M2 --> T2[[Telemetry]]:::queue --> D2[Fleet view]:::client
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Inconsistent settings | Every team hand-tunes | Central policies with sane defaults |
| Bad global config | Pushed everywhere at once | Validation, canary, automatic rollback |
| Retry storms | Retries at many layers | Budgets, single retry layer, deadlines |
| Silent breakers | No visibility | Fleet dashboard, alerts on open breakers |
| Language sprawl | Libraries in many languages | Sidecar proxies for uniform behaviour |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Local decisions, central config | Central breaker service on the request path | No extra hop or dependency |
| Sidecar (or shared library) | Per-team implementations | Consistency across languages |
| Retry budgets | Fixed retry counts | Caps amplification during incidents |
| Outlier ejection before breaking | Breaker only | Removes one bad instance without failing the destination |
| Static stability | Fail closed without control plane | Outage of the control plane changes nothing |

## 9. Senior signals

- Keeps decisions local and configuration central, and explains why.
- Knows how retries amplify failures and limits them with budgets and deadlines.
- Uses bulkheads and outlier detection, not just breakers.
- Plans safe config rollout and static stability.
- Makes the system observable and testable with chaos experiments.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, scale, overhead, who configures |
| 5 to 10 | Estimate decisions, config size, telemetry |
| 10 to 15 | Policy model and API |
| 15 to 25 | Architecture: control plane, sidecars or libraries, telemetry |
| 25 to 33 | Breaker state machine and outlier detection |
| 33 to 40 | Retries, budgets, deadlines, bulkheads, shedding |
| 40 to 45 | Rollout safety, testing, trade-offs |

**Common mistakes:** a central breaker service called on every request; retrying at every layer; tripping on caller errors; no visibility of breaker state.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | A breaker | Plus retries and timeouts | Plus bulkheads, overrides, fleet view, overhead |
| Architecture | Central service in path | Libraries | Local enforcement with central config |
| Breaker logic | On/off | Three states | Rolling windows, min requests, right error classes |
| Retries | Ignored | Backoff | Budgets, single layer, deadline propagation |
| Isolation | Ignored | Timeouts | Bulkheads, outlier ejection, shedding |
| Operability | Ignored | Dashboards | Canary config, static stability, chaos testing |
| Scale | Ignored | Mentioned | Config push, telemetry volume handled |

## 12. Concepts used

- [Circuit breaker and retries](../../concepts/06-transactions-resilience/circuit-breaker.md)
- [Backpressure and load shedding](../../concepts/06-transactions-resilience/backpressure.md)
- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)
- [Proxies](../../concepts/04-performance/proxies.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Nygard, "Release It!", 2nd edition, 2018. https://pragprog.com/titles/mnee2/release-it-second-edition/
- Envoy documentation, "Circuit breaking" and "Outlier detection". https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking
- Google SRE Book, "Handling Overload" and "Addressing Cascading Failures". https://sre.google/sre-book/addressing-cascading-failures/
- Netflix Technology Blog, "Performance Under Load" (adaptive concurrency limits), 2018. https://netflixtechblog.medium.com/performance-under-load-3e6fa9a60581
