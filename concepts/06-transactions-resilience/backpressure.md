# Backpressure and load shedding

> Module 6: Transactions and resilience · Depth: standard · Used in: API gateway, rate limiter, stream processing pipelines, video upload, flash sales, ticketing, notification fan-out

**In one line:** when work arrives faster than a system can handle it, either push back on the sender (backpressure) or deliberately drop some work (load shedding), so the system keeps serving what it can instead of collapsing.

<!-- anim: shed-sim -->

## 1. The problem it solves

Every server has a maximum throughput. When offered load goes above it, requests queue. A queue is fine for short bursts, but under sustained overload it only grows. Latency then climbs past the point where clients give up, and the server spends its capacity on requests whose callers have already left. Throughput of useful work (goodput) can fall to zero while CPU sits at 100%. Clients retry, which adds more load. This is **congestion collapse**, and it is how a traffic spike turns into a long outage.

Backpressure and load shedding keep a system inside its capacity, so it degrades gracefully: some requests are refused quickly, and the rest are served well.

## 2. Intuition

A nightclub with a capacity of 300 does not let 900 people inside and hope for the best: nobody could move, and the bar could serve no one. A bouncer holds the queue at the door (backpressure) and, if the queue gets absurdly long, tells people at the back that tonight is full (shedding). Guests with reservations go to the front (priority). The 300 inside have a good night instead of 900 having a terrible one.

## 3. How it works

### Backpressure: slow the sender

The consumer signals that it is full, and the producer slows down or waits.

- **Bounded buffers:** a producer blocks or gets an error when a fixed-size queue is full, instead of the queue growing forever.
- **Pull-based flow:** consumers ask for N items at a time (Kafka consumers poll; Reactive Streams `request(n)`; gRPC and HTTP/2 flow-control windows). Nothing is sent that was not asked for.
- **TCP:** the receive window is backpressure built into the network.
- **HTTP 429 or 503 with `Retry-After`:** tells clients to come back later.

Backpressure works when the sender can slow down (an internal pipeline, a batch job). It does not work for millions of independent users, who will just keep clicking; for them you need shedding.

### Load shedding: drop work deliberately

- **Reject early and cheaply:** at the load balancer or at the very start of request handling, before doing expensive work. A fast 503 costs microseconds; a slow timeout costs a thread for seconds.
- **Bound the queue by time, not just size:** drop requests that have waited longer than the client will wait (their deadline has passed). Serving them is pure waste.
- **Prioritise:** shed by request type. Keep checkout, login and payment; shed recommendations, prefetches, analytics beacons and retries first. Google, Netflix and others tag requests with criticality.
- **Serve newest first under overload (LIFO):** when the queue is long, the oldest requests are the ones most likely to have been abandoned. Some systems switch from FIFO to LIFO when overloaded.
- **Adaptive concurrency limits:** measure latency and lower the number of concurrent requests allowed when latency rises (Netflix's concurrency-limits library, inspired by TCP congestion control).

### Related tools

| Tool | Protects | How |
| --- | --- | --- |
| Rate limiting | A service from a single noisy client | Per-client quota (requests per second) |
| Load shedding | A service from total overload | Reject when the service is past capacity, whoever sends |
| Backpressure | A pipeline stage from an upstream stage | Slow the sender |
| Circuit breaker | A caller from a failing dependency | Stop calling it for a while |
| Autoscaling | Long-term capacity | Add instances; takes minutes, so shedding covers the gap |

### Diagram

```mermaid
flowchart TB
    U[Users]:::client --> LB[Load balancer<br/>connection limits]:::edge
    LB --> GW[API gateway<br/>per-client rate limits]:::edge
    GW --> ADM{Admission control<br/>concurrency limit, priority}:::edge
    ADM -->|critical: checkout, login| Q1[Bounded queue<br/>drop after deadline]:::queue --> SVC[Service workers]:::svc
    ADM -->|normal| Q2[Bounded queue]:::queue --> SVC
    ADM -.when full: 503 with Retry-After.-> REJ[Fast rejection]:::bad
    SVC --> DS[Downstream pipeline<br/>pull-based, bounded buffers]:::queue
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Workflow: a flash sale at 3 times capacity

1. Traffic jumps from 1,000 to 3,000 requests per second; the service handles 1,000.
2. The gateway's per-client rate limits block bots and scripts sending far above normal.
3. Admission control sees the concurrency limit reached. It admits checkout and login requests first, and returns 503 with `Retry-After: 5` to browse and recommendation requests.
4. Requests that wait in a queue longer than their deadline are dropped before processing.
5. Clients back off with jitter, so retries are spread out instead of arriving in waves.
6. Autoscaling adds instances over the next few minutes, admission limits rise with them, and fewer requests are shed.
7. Throughout, the service answers about 1,000 requests per second within its normal latency, instead of answering none.

## 4. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Queue vs reject | Queueing smooths short bursts; rejecting protects latency under sustained overload. Use a small bounded queue and reject beyond it. |
| Static vs adaptive limits | Static limits are simple but go stale as code and hardware change; adaptive limits track reality but are harder to reason about. |
| Where to shed | At the edge saves the most work; deeper in the stack has more context about priority. |
| FIFO vs LIFO under load | FIFO is fair; LIFO serves requests whose users are still waiting. |
| Shed vs degrade | Instead of rejecting, serve a cheaper version (cached page, fewer results). |

## 5. In the interview

**When to bring it up:** in any design with spiky traffic (sales, ticket drops, viral content, breaking news), with a pipeline where one stage is slower than another, or when asked "what happens if traffic is 10 times higher?"

**30-second explanation:** "Each service has an adaptive concurrency limit. Past it, we shed by priority: background and recommendation calls first, checkout last, with fast 503s and `Retry-After` so clients back off. Queues are bounded and drop requests whose deadline has passed. Between pipeline stages we use Kafka, so consumers pull at their own pace and lag is the backpressure signal for autoscaling."

**Follow-ups interviewers ask:**

- Why not just add a big queue? (It hides overload until latency passes timeouts; then all work is wasted.)
- How do you decide what to shed? (Criticality tags per endpoint; retries and prefetches go first.)
- How do clients behave when shed? (Exponential backoff with jitter, honouring `Retry-After`.)

## 6. Practice

<details><summary>Q1. A service has a 10,000-request queue and handles 1,000 requests per second. Clients time out after 2 seconds. Traffic jumps to 1,500 per second for a minute. What happens?</summary>

The queue grows by 500 requests each second. After about 4 seconds the queue holds 2,000 requests, so a new request waits 2 seconds, which is the client timeout. From then on most served requests are already abandoned: the server is 100% busy but almost no response is useful, and clients retry, adding more load. The 10,000-slot queue lets this go on for a long time. Fix: bound the queue to about 1 second of work or less, reject beyond that with 503, drop queued requests whose deadline has passed, and shed low-priority requests first. Then about 1,000 requests per second keep succeeding throughout.

</details>

<details><summary>Q2. In a video processing pipeline, uploads arrive faster than transcoding can keep up during peak hours. Should you use backpressure or shedding?</summary>

Backpressure, mostly. Uploads are stored first and transcoding jobs go into a durable queue; transcoders pull jobs as they have capacity, so the queue absorbs the peak and drains overnight. Users see "processing" for longer. Add priority (paid creators or short videos first) and autoscale transcoders on queue age. Shedding (refusing uploads) is a last resort, only if storage or queue limits are at risk, and then it should be a clear "try again later" at upload time, not a silent drop.

</details>

## 7. Related

- Concepts: [Circuit breaker, retries and bulkheads](circuit-breaker.md), [Message queue fundamentals](../05-async-events/message-queues.md), [Load balancing](../04-performance/load-balancing.md), [Stream processing](../05-async-events/stream-processing.md), rate limiter (problem)
- Problems: rate limiter, API gateway, ticket booking, flash sale, video processing pipeline

## References

- AWS Builders' Library, "Using load shedding to avoid overload". https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/
- Google SRE Book, chapter 21, "Handling Overload". https://sre.google/sre-book/handling-overload/
- Google SRE Book, chapter 22, "Addressing Cascading Failures". https://sre.google/sre-book/addressing-cascading-failures/
- Netflix Tech Blog, "Performance Under Load" (adaptive concurrency limits). https://netflixtechblog.medium.com/performance-under-load-3e6fa9a60581
- Reactive Streams specification. https://www.reactive-streams.org/
