# Circuit breaker, retries and bulkheads

> Module 6: Transactions and resilience · Depth: standard · Used in: API gateway, payment system, any service with downstream dependencies, notification system, ride sharing

**In one line:** stop one failing dependency from taking down everything that calls it: bound every wait with a timeout, retry carefully, stop calling a dependency that keeps failing (circuit breaker), and keep each dependency's resources separate (bulkhead).

<!-- anim: breaker-sim -->

## 1. The problem it solves

Service A calls service B. B becomes slow, not down, just slow. Every request in A now waits on B, holding a thread, a connection and memory. A's thread pool fills, so A stops answering even requests that never needed B. Services that call A then fill up too, and within minutes a slowdown in one leaf service has taken down the whole site. This is a **cascading failure**, and retries make it worse: each layer retrying multiplies the load on B exactly when B is struggling.

These four patterns, together, contain the blast radius of a failure.

## 2. Intuition

A circuit breaker in your house cuts power when a fault draws too much current, so one bad appliance does not set the wiring on fire. After a while you flip it back and see if the fault is gone. A bulkhead is the watertight wall in a ship's hull: a leak floods one compartment, not the whole ship. A timeout is simply refusing to wait on hold forever. And a sensible retry is calling back once after a pause, not redialling every second.

## 3. How it works

### Timeouts

- Every network call gets a timeout, set from the dependency's normal p99 latency plus margin, not a library default of 30 seconds or infinity.
- Use a **deadline** that travels with the request (gRPC deadlines, a header): if the user's request has 800 ms left, a downstream call must not wait 2 seconds.
- Without timeouts, none of the other patterns work, because a hung call never produces a failure to react to.

### Retries

Retry only when it can help and is safe:

- **Only transient errors:** timeouts, 503, connection resets. Not 400 or 404, which will fail again.
- **Only idempotent operations** or ones with an idempotency key. See [Idempotency](../05-async-events/idempotency.md).
- **Exponential backoff with jitter:** wait 100 ms, 200 ms, 400 ms… each multiplied by a random factor, so thousands of clients don't retry in sync.
- **Retry at one layer only**, usually the outermost or the one closest to the failing call. Retrying at every layer multiplies load: 3 retries at each of 3 layers is up to 64 attempts at the bottom.
- **Retry budget:** cap retries to a share of normal traffic (for example 10%), so retries can't double the load during an outage.

<!-- anim: retry-storm -->

### Circuit breaker

A small state machine wrapped around calls to one dependency:

| State | Behaviour | Moves to |
| --- | --- | --- |
| Closed | Calls pass through; failures and slow calls are counted over a sliding window | Open, when the failure rate crosses a threshold (say 50% of at least 20 calls) |
| Open | Calls fail immediately without touching the dependency; a fallback is used | Half-open, after a cool-down (say 5 to 30 seconds) |
| Half-open | A few trial calls are let through | Closed if they succeed; open again if they fail |

Failing fast frees the caller's threads, gives the dependency room to recover, and gives users a quick answer. Good **fallbacks**: cached or stale data, a default (no recommendations instead of an error page), a queued request to process later, or a clear error message. Libraries: Resilience4j (Java), Polly (.NET), and service meshes such as Envoy and Istio (outlier detection, which ejects failing hosts).

### Bulkheads

Give each dependency its own limited pool of resources: a separate thread pool or a concurrency limit (semaphore) per dependency, separate connection pools, even separate service instances for critical and non-critical traffic. When the recommendations service hangs, it can use up only its own 20 threads; checkout's pool is untouched.

### How they fit together

```mermaid
flowchart TB
    REQ[Incoming request<br/>deadline 800 ms]:::client --> API[Product page API]:::svc
    API --> BH1[Bulkhead: pricing<br/>max 50 concurrent]:::edge
    API --> BH2[Bulkhead: reviews<br/>max 20 concurrent]:::edge
    API --> BH3[Bulkhead: recommendations<br/>max 20 concurrent]:::edge
    BH1 --> CB1[Breaker + timeout 200 ms<br/>1 retry with jitter]:::edge --> PR[Pricing service]:::svc
    BH2 --> CB2[Breaker + timeout 150 ms<br/>no retry]:::edge --> RV[Reviews service]:::svc
    BH3 --> CB3[Breaker OPEN]:::bad -.fallback.-> FB[(Cached popular items)]:::cache
    CB3 -.no calls.-> RC[Recommendations<br/>failing]:::bad
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Workflow: a dependency fails and recovers

```mermaid
sequenceDiagram
    participant A as Caller
    participant CB as Breaker
    participant B as Dependency
    A->>CB: call 1 to 20
    CB->>B: forward
    B--xCB: 12 of 20 time out
    Note over CB: failure rate 60 percent, over 50 percent<br/>state = OPEN for 10 s
    A->>CB: call 21
    CB-->>A: fail fast, use fallback, 1 ms
    Note over CB: 10 s later, state = HALF-OPEN
    A->>CB: call 300
    CB->>B: trial call
    B-->>CB: 200 OK in 40 ms
    Note over CB: trials pass, state = CLOSED
```

## 4. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Short vs long timeout | Short: fails fast, but may cut off slow but successful calls. Long: fewer false failures, threads held longer. |
| Breaker per host vs per service | Per host ejects one bad instance; per service protects against a whole-service outage. Meshes often do both. |
| Count-based vs time-based window | Count: reacts the same at any traffic level. Time: better for low-traffic calls, but needs a minimum number of calls. |
| Thread-pool vs semaphore bulkhead | Thread pool isolates fully and supports timeouts, at the cost of threads. Semaphore is lighter but runs on the caller's thread. |
| Library vs service mesh | Library: rich fallbacks in code. Mesh: consistent policy for every service without code changes, but only at the network level. |

## 5. In the interview

**When to bring it up:** whenever your design has a synchronous call to another service, especially one that is not critical to the request, or a third-party API (payments, maps, email).

**30-second explanation:** "Every downstream call has a timeout derived from the request's deadline. Calls to the recommendation service sit behind a circuit breaker with its own small concurrency limit; if it fails, the breaker opens and we show cached popular items, so the product page still loads. We retry only idempotent calls, once, with jittered backoff, and only at the gateway layer, to avoid retry storms."

**Follow-ups interviewers ask:**

- What is the fallback when the breaker is open? (Stale cache, default, degrade the feature, or queue the work.)
- Why not retry three times everywhere? (Multiplicative load at the bottom; retry at one layer with a budget.)
- How do you choose the timeout? (From the dependency's p99 and the remaining request deadline.)
- How is this different from load shedding? (Breakers protect the caller from a bad dependency; shedding protects a server from too much load. See [Backpressure](backpressure.md).)

## 6. Practice

<details><summary>Q1. The product page calls pricing, reviews and recommendations. Recommendations starts taking 10 seconds per call. What happens without these patterns, and what changes with them?</summary>

Without them, every product page request waits up to 10 seconds on recommendations, the page server's threads fill up, and soon pricing and reviews calls can't even start: the whole page is down because of an optional widget. With a 200 ms timeout, the wait is bounded. With a bulkhead of 20 concurrent calls, only those 20 threads are tied up. With a circuit breaker, once failures pass the threshold, calls fail instantly and the page renders with cached popular items instead. Users see a slightly less personalised page instead of an error.

</details>

<details><summary>Q2. A payment provider has a brief outage. Your service retries each payment 5 times immediately, and so does the gateway in front of it. What goes wrong when the provider comes back?</summary>

Every failed payment becomes up to 6 × 6 = 36 attempts, all arriving in tight loops. When the provider recovers, it is hit by a wall of retries many times normal traffic and may fall over again. Also, a timed-out payment may have succeeded, so non-idempotent retries can double-charge. Fix: retry at one layer only, with exponential backoff and jitter, a retry budget, and an idempotency key on every payment request. Add a circuit breaker so that during the outage you stop sending and tell users "payment is delayed" rather than hammering the provider.

</details>

## 7. Related

- Concepts: [Backpressure and load shedding](backpressure.md), [Idempotency and exactly-once](../05-async-events/idempotency.md), [Load balancing](../04-performance/load-balancing.md), [Microservice patterns](microservice-patterns.md), observability
- Problems: API gateway, payment system, e-commerce product page, notification system

## References

- Nygard, "Release It! Design and Deploy Production-Ready Software", 2nd edition, Pragmatic Bookshelf, 2018.
- Fowler, "CircuitBreaker", 2014. https://martinfowler.com/bliki/CircuitBreaker.html
- AWS Builders' Library, "Timeouts, retries, and backoff with jitter". https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/
- Brooker, "Exponential Backoff And Jitter", AWS Architecture Blog, 2015. https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/
- Resilience4j documentation, "CircuitBreaker". https://resilience4j.readme.io/docs/circuitbreaker
