# Design a rate limiter

> Tier: Arch 25 · Difficulty: medium · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [proxies and API gateways](../../concepts/04-performance/proxies.md), [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md), [backpressure and load shedding](../../concepts/06-transactions-resilience/backpressure.md), [circuit breaker](../../concepts/06-transactions-resilience/circuit-breaker.md)

**In one line:** decide, in well under a millisecond and across many servers, whether each request from a client is within its allowed rate, and reject the excess with a clear 429 before it reaches the backend.

Interviewers use this problem to see whether you know the algorithms and their trade-offs, can make a shared counter correct under concurrency, and keep the limiter from becoming a new single point of failure on every request.

<!-- anim: rl-algos -->

## 1. Clarify requirements

**Functional**

- Limit requests per client identity: API key, user id, or IP address for anonymous traffic.
- Rules are configurable per plan and per endpoint, for example "free plan: 100 requests per minute on `/search`, 1,000 per day overall".
- Rejected requests get HTTP 429 with `Retry-After` and rate limit headers.
- Limits apply across all servers: a client can't get more by hitting different gateways.

**Non-functional**

- Adds under 1 ms at p99 to each request.
- Very high availability: if the limiter breaks, the API must keep working (fail open), except where the business says otherwise.
- Accuracy: small overshoot (a few percent) is acceptable for normal APIs; strict limits for things like OTP sends.
- Scale: 1 million requests per second, 10 million active keys.

**Out of scope:** billing, abuse detection with machine learning, DDoS at the network layer (handled by the CDN or a scrubbing service).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Limiter checks | One per request | 1M per second at peak |
| Memory per key (token bucket) | Tokens + last refill time + key name, about 64 bytes | 10M keys × 64 B ≈ 640 MB |
| Redis operations | One Lua call per request | 1M ops/s, so 10 to 15 shards at about 100k ops/s each with headroom |
| Network | About 100 bytes per call each way | About 200 MB/s across the cluster |

Conclusion: memory is tiny; the challenge is operations per second and latency, so the store must be in memory, sharded by key, and close to the gateways.

<!-- anim: rl-estimate -->

## 3. API design

The limiter is mostly invisible middleware, but it has a contract with clients and an admin API.

```http
# Response headers on every request (IETF RateLimit header fields draft)
RateLimit-Limit: 100
RateLimit-Remaining: 37
RateLimit-Reset: 23

# When limited
429 Too Many Requests
Retry-After: 2
{ "error": "rate_limited", "limit": "100/min", "retry_after_s": 2 }

# Internal check API (if the limiter is a separate service)
POST /v1/check  { "key": "k_42", "rule": "search:free", "cost": 1 }
200 { "allowed": true, "remaining": 37, "reset_ms": 23000 }

# Admin
PUT /v1/rules/search:free  { "limit": 100, "window": "60s", "algorithm": "token_bucket", "burst": 20 }
```

## 4. Data model

```mermaid
erDiagram
    RULE {
        string rule_id PK "e.g. search:free"
        string match "endpoint pattern and plan"
        int limit
        int window_seconds
        string algorithm "token_bucket, sliding_window"
        int burst
        bool fail_closed "true for OTP, login"
    }
    COUNTER {
        string key PK "rl:{rule}:{client}"
        float tokens "token bucket"
        bigint last_refill_ms
        int ttl_seconds "expire idle clients"
    }
    RULE ||--o{ COUNTER : "applied as"
```

Rules live in a small database and are cached in every gateway (pushed on change). Counters live only in Redis with a TTL, so idle clients cost nothing. Losing counters on a Redis failure resets limits briefly, which is acceptable.

## 5. High-level design

```mermaid
flowchart TB
    C[Clients]:::client --> CDN[CDN and WAF<br/>IP-level abuse rules]:::edge --> GW[API gateway fleet<br/>limiter middleware, local rule cache]:::edge
    GW -->|one Lua call per request| R[(Redis cluster<br/>counters sharded by key)]:::cache
    GW --> S[Backend services]:::svc
    RS[(Rules DB)]:::db -.push changes.-> GW
    GW -.decisions sampled.-> K[Kafka]:::queue --> AN[Analytics and alerting<br/>top limited clients]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

**Where to put the limiter:** in the API gateway or a sidecar, so every service gets it without code changes and rejected requests never reach the backend. A shared library is an option inside services for business limits (for example "3 password resets per hour").

### Check path (animated)

<!-- anim: rl-flow -->

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant R as Redis shard for k_42
    participant B as Backend
    C->>G: GET /v1/search, key k_42
    G->>G: match rule search:free from local cache
    G->>R: EVAL token_bucket.lua rl:search:free:k_42 now cost=1
    alt tokens available
        R-->>G: allowed, remaining 37
        G->>B: forward
        B-->>G: 200
        G-->>C: 200 with RateLimit headers
    else empty
        R-->>G: denied, retry in 1.2 s
        G-->>C: 429 Retry-After 2
    end
```

1. The gateway identifies the client (API key, user id from the token, or IP) and matches rules from its in-memory cache.
2. It runs one Lua script on the Redis shard that owns the key. The script refills tokens based on elapsed time, takes the cost, sets a TTL and returns the result, all atomically.
3. Allowed requests go to the backend with rate limit headers; denied ones get 429 immediately.
4. Failure path: Redis calls have a very short timeout (a few ms). On timeout the gateway falls back to a local in-memory limiter (global limit divided by the number of gateways) and a circuit breaker stops calling Redis for a while.

## 6. Deep dives

### Deep dive 1: choosing the algorithm

| Algorithm | How it works | Pros | Cons |
| --- | --- | --- | --- |
| Fixed window counter | Count per calendar window (`INCR rl:k:202612161015`, expire at window end) | Simplest, one counter | Up to 2× the limit across a window boundary |
| Sliding window log | Store each request timestamp in a sorted set; count those within the window | Exact | Memory grows with the limit; expensive for large limits |
| Sliding window counter | Weighted mix of the previous and current window counts | Close to exact, 2 counters | Approximation assumes even spread inside the previous window |
| Token bucket (chosen) | Bucket of size B refills at rate r; each request takes a token | Allows controlled bursts, smooth average, 2 numbers | Two parameters to tune |
| Leaky bucket | Requests join a queue drained at a fixed rate | Perfectly smooth output | Adds queueing delay; better for shaping outbound traffic than for APIs |

The simulator at the top runs all five on the same traffic. Token bucket is the usual default for APIs (Stripe and AWS API Gateway use it) because clients naturally send bursts.

### Deep dive 2: correctness across many gateways

- **Race:** "GET count, compare, SET count + 1" from two gateways at once lets both through. Use an atomic operation: `INCR` (fixed window), or a Lua script (token bucket, sliding window). Redis runs scripts one at a time, so there is no interleaving.
- **Clock:** compute time inside Redis (`TIME` in the script) or pass the gateway's time and tolerate small skew; never mix clocks within one key.
- **Sharding:** keys are spread by hash slot across the Redis cluster. All state for one key lives on one shard, so a check is one round trip.
- **Hot keys:** one huge client can saturate one shard. Options: split its budget across N sub-keys (`k_42:{0..7}`, each with limit/8, pick one at random), or give big clients a local pre-allocation of tokens that gateways fetch in batches.

### Deep dive 3: latency and availability

- **Batch and pre-fetch:** a gateway can take 10 tokens at a time for a busy key and spend them locally, cutting Redis calls by 10× at the cost of slight overshoot.
- **Local-first limiting:** for very high traffic, keep counters in each gateway and sync them to Redis asynchronously every 100 ms. Accuracy depends on how evenly traffic spreads across gateways.
- **Fail open vs closed:** most endpoints fail open (allow) when Redis is down; login, OTP and payment attempt limits fail closed (deny) because the cost of abuse is higher than a brief outage.
- **Multi-region:** limits are usually enforced per region with the global limit split across regions, since a cross-region round trip per request is far too slow.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x: one server]
      A1[Client]:::client --> B1[App with in-memory limiter]:::svc
    end
    subgraph X100[100x: this design]
      A2[Clients]:::client --> E2[CDN WAF]:::edge --> G2[Gateway fleet<br/>local fallback limiter]:::edge
      G2 --> R2[(Redis cluster 12 shards<br/>replicas per shard)]:::cache
      G2 --> S2[Services]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| In-memory limiter per server | More than one server | Shared store (Redis) |
| Single Redis | About 100k ops/s | Redis Cluster, sharded by key |
| One hot client | One shard saturated | Split budgets, token pre-fetch |
| Redis outage | Any time | Short timeouts, local fallback, circuit breaker |
| Cross-region latency | Global users | Per-region limits |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Token bucket | Fixed window | Allows bursts without the 2× boundary problem |
| Redis with Lua | Database counters | Sub-millisecond, atomic, TTLs built in |
| Limiter in the gateway | Each service implements its own | One place, rejects before work is done |
| Fail open by default | Fail closed everywhere | The limiter must not become the outage |
| Per-region limits | Global exact counting | Cross-region calls on every request are too slow |

## 9. Senior signals

- Compares algorithms with concrete failure cases (boundary burst, memory of the log) and picks one for a reason.
- Spots the read-modify-write race and solves it with atomic operations.
- Plans for Redis failure: timeouts, fallback, fail open vs closed per endpoint.
- Handles hot keys and multi-region limits.
- Returns proper 429s with `Retry-After` and headers so clients can behave well.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify: who is limited (key, user, IP), rules, accuracy, fail-open policy, scale |
| 5 to 10 | Estimate ops per second and memory; conclude in-memory and sharded |
| 10 to 15 | Where the limiter sits; client contract (429, headers) |
| 15 to 25 | Algorithms compared; pick token bucket |
| 25 to 35 | Distributed correctness: atomic Lua, sharding, hot keys |
| 35 to 42 | Failure handling, latency tricks, multi-region |
| 42 to 45 | Summary and trade-offs |

**Common mistakes:** a fixed window without mentioning the boundary burst; "GET then SET" without atomicity; no plan for Redis being down; putting limiter state in a relational database.

## 11. Self-scoring rubric

Score 0 to 2 per line. 13 or more out of 16 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | None | Limit per user | Identities, rules, accuracy, fail policy |
| Estimation | None | QPS only | QPS and memory driving the store choice |
| Algorithms | One, no trade-offs | Two compared | Three or more with failure cases, justified pick |
| Placement | Not discussed | Gateway | Gateway vs library vs service with reasons |
| Concurrency | Race ignored | Mentions locks | Atomic Lua or INCR, explains why |
| Scaling | Single Redis | Sharded | Sharded, hot keys, multi-region |
| Failure handling | None | Mentions fallback | Timeouts, local fallback, open vs closed per endpoint |
| Client contract | None | 429 | 429, Retry-After, rate limit headers |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Proxy and reverse proxy (API gateway)](../../concepts/04-performance/proxies.md)
- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)
- [Backpressure and load shedding](../../concepts/06-transactions-resilience/backpressure.md)
- [Circuit breaker, retries and bulkheads](../../concepts/06-transactions-resilience/circuit-breaker.md)

## References

- Stripe Engineering, "Scaling your API with rate limiters". https://stripe.com/blog/rate-limiters
- Cloudflare blog, "How we built rate limiting capable of scaling to millions of domains". https://blog.cloudflare.com/counting-things-a-lot-of-different-things/
- IETF draft, "RateLimit header fields for HTTP". https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/
- Redis documentation, "Rate limiting" patterns with INCR and Lua. https://redis.io/glossary/rate-limiting/
