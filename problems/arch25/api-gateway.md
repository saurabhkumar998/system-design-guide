# Design an API gateway

> Tier: Arch 25 · Difficulty: medium · Concepts: [proxies](../../concepts/04-performance/proxies.md), [load balancing](../../concepts/04-performance/load-balancing.md), [security basics](../../concepts/08-specialised/security-basics.md), [circuit breaker](../../concepts/06-transactions-resilience/circuit-breaker.md), [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)

**In one line:** a single front door for hundreds of microservices that routes each request to the right service and handles the shared chores (TLS, authentication, rate limits, retries, observability) once, adding only a millisecond or two.

<!-- anim: gw-flow -->

## 1. Clarify requirements

**Functional**

- Route requests by host, path, method and headers to backend services; support versions and canary splits.
- Authenticate (API keys, OAuth/JWT), authorise coarse scopes, and pass identity downstream.
- Rate limiting and quotas per API key, user and route.
- Request and response transforms (headers, small rewrites), CORS, compression, optional response caching.
- Resilience: timeouts, retries for safe requests, circuit breaking, load balancing across instances.
- Observability: access logs, metrics per route, distributed-trace headers.
- A control plane so teams can change routes and policies without redeploying the gateway.

**Non-functional**

- 500k requests per second at peak, across regions.
- Added latency under 2 ms p99 (excluding backend time).
- 99.99% available: the gateway is in front of everything.
- Config changes take effect within seconds, with rollback.

**Out of scope:** business logic and response aggregation beyond simple cases (a backend-for-frontend service does that), the identity provider itself, a service mesh for east-west traffic (mention it).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Gateway nodes | 500k ÷ 20k req/s per node × 1.5 headroom | About 40 nodes, split across regions |
| Rate-limit checks | 500k per second | Too many for one Redis; shard or use local buckets |
| Access logs | 500k × 500 B | 250 MB/s, ship asynchronously |
| Route table | 5,000 routes × 2 KB | 10 MB, in memory on every node |
| Connections to backends | 40 nodes × 300 services × pool of 20 | 240k pooled connections, reuse them |

<!-- anim: gw-budget -->

## 3. API design

The gateway's data plane is transparent: clients call the public API. The interesting API is the control plane that teams use:

```text
PUT  /admin/routes/{id}
     {match: {host: "api.shop.com", path_prefix: "/v2/orders", methods: ["GET","POST"]},
      upstream: {service: "orders", split: [{version: "v2", weight: 90}, {version: "v3", weight: 10}]},
      plugins: {auth: "jwt", rate_limit: {per: "user", limit: 600, window: "1m"},
                timeout_ms: 2000, retries: {on: ["connect-failure"], max: 1}}}
GET  /admin/routes?service=orders
POST /admin/keys            {consumer, scopes, quota}
POST /admin/config/rollback {to_version}
```

Configuration is versioned. Every change is validated, stored, and pushed to all nodes; nodes report which version they run.

## 4. Data model

```mermaid
erDiagram
    ROUTE {
        string route_id PK
        string host
        string path_prefix
        string methods
        string upstream_service FK
        json plugins
        int config_version
    }
    UPSTREAM {
        string service PK
        json instances "from service discovery"
        string lb_policy
        json health_check
    }
    CONSUMER {
        string consumer_id PK
        string api_key_hash
        string scopes
        json quota
    }
    RATE_COUNTER {
        string key PK "consumer plus route plus window"
        int count
        int ttl_s
    }
    UPSTREAM ||--o{ ROUTE : serves
```

Routes, upstreams and consumers live in the control plane's database and are cached in memory on every gateway node. Rate counters live in a fast shared store (or locally, approximated).

## 5. High-level design

```mermaid
flowchart TB
    U[Clients: web, mobile, partners]:::client --> DNS[GeoDNS / anycast]:::edge
    DNS --> LB[L4 load balancer]:::edge
    LB --> G1[Gateway node<br/>TLS, routing, auth, limits, retries]:::svc
    LB --> G2[Gateway node]:::svc
    G1 --> RL[(Rate-limit store<br/>sharded Redis)]:::cache
    G1 --> S1[Orders service]:::svc
    G1 --> S2[Users service]:::svc
    G2 --> S3[Catalog service]:::svc
    CP[Control plane<br/>admin API, validation, versions]:::svc --> CDB[(Config DB)]:::db
    CP -.push config.-> G1
    CP -.push config.-> G2
    SD[Service discovery]:::edge -.instances.-> G1
    G1 -.logs, metrics, traces.-> OBS[Observability pipeline]:::queue
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Request pipeline

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway
    participant R as Rate-limit store
    participant S as Service
    C->>G: HTTPS GET /v2/orders/9
    G->>G: TLS, route match, JWT verify with cached keys
    G->>R: check quota for user 42
    R-->>G: 37 of 600 used
    G->>S: GET /orders/9 with user id and trace id, timeout 2 s
    S-->>G: 200
    G-->>C: 200, compressed
    G--)G: async access log and metrics
```

1. DNS and an L4 balancer spread clients over gateway nodes in the nearest region.
2. The node terminates TLS, matches the route, runs the route's filter chain: authentication, authorisation, rate limiting, transforms.
3. It picks a healthy backend instance (least requests, from service discovery) and forwards with a timeout and tracing headers.
4. The response streams back through response filters; logs and metrics are emitted asynchronously.
5. Failure path: over quota gives 429; failed authentication gives 401; an unhealthy backend trips the circuit breaker and returns 503 quickly (or a cached fallback); a gateway node dying is absorbed by the L4 balancer.

## 6. Deep dives

### Deep dive 1: keeping the data plane fast and safe

- Routing with a radix tree or precompiled matcher: microseconds even with thousands of routes.
- JWTs checked locally with cached signing keys (refreshed from the identity provider's key endpoint); opaque tokens cached for their lifetime.
- Event-driven, non-blocking I/O (Envoy, NGINX) with connection pooling and HTTP/2 to backends.
- Plugins run in a fixed order with per-plugin time budgets; a slow plugin must not stall the event loop.
- The gateway must never become a monolith: no business logic, no per-team custom code in the hot path without isolation (WebAssembly filters are one answer).

<!-- anim: proxy-kinds -->

### Deep dive 2: rate limiting at 500k requests per second

<!-- anim: rl-algos -->

- One central counter per request is a hot spot. Options: shard counters by key across a Redis cluster; keep **local token buckets** per node that sync with the shared store every few hundred ms (small over-admission accepted); or give each node a slice of the quota.
- Decide behaviour when the counter store is down: fail open (let traffic through) for most APIs, fail closed for expensive ones. Say this explicitly.
- Return `429` with `Retry-After` and rate-limit headers so well-behaved clients slow down.
- See the full [rate limiter](rate-limiter.md) design.

### Deep dive 3: resilience and safe config rollout

<!-- anim: breaker-sim -->

- Timeouts per route, retries only for idempotent requests or connect failures, a retry budget (at most 10% extra traffic) to avoid retry storms.
- Circuit breakers and outlier detection per upstream instance; load shedding when the gateway itself is overloaded (drop low-priority traffic first).
- Config: validate, then roll out to a canary set of gateway nodes, watch error rates, then everywhere. Nodes keep the last good config if the control plane is down (static stability).
- Canary and blue-green releases for services are just weighted routes.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::client --> G1[2 NGINX nodes with static config]:::svc --> S1[Services]:::svc
    end
    subgraph X100[100x]
      C2[Clients]:::client --> E2[Anycast + L4 in each region]:::edge --> G2[Gateway fleet per region<br/>pushed config, local limits]:::svc
      G2 --> S2[Services, mesh for east-west]:::svc
      CP2[Control plane with canary rollout]:::svc -.-> G2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Shared rate-limit store | Every request hits one Redis | Sharding, local buckets, quota slices |
| Token introspection | Network call per request | Signed tokens, caching |
| Bad config | Global outage in seconds | Validation, canary rollout, last-known-good |
| One slow backend | Ties up gateway connections | Timeouts, breakers, per-upstream connection limits |
| Gateway as bottleneck team | Every change needs the platform team | Self-service routes with guardrails |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Thin gateway, no business logic | Smart gateway that aggregates | Avoids a shared monolith; BFFs aggregate |
| Local JWT validation | Call auth service per request | Latency and availability |
| Approximate distributed rate limits | Exact global counter | Exactness costs a network hop and a hot spot |
| Push config to nodes | Nodes read config DB per request | Fast and survives control-plane outages |
| Fail open on limiter outage (default) | Fail closed | Keeps the product up; protect expensive routes separately |

## 9. Senior signals

- Separates data plane and control plane and explains static stability.
- Keeps added latency in a budget and avoids per-request network calls.
- Treats distributed rate limiting as an accuracy versus cost trade-off.
- Talks about retry budgets, breakers and safe config rollout.
- Draws the line between gateway, BFF and service mesh.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, scale, latency budget, availability |
| 5 to 10 | Estimate nodes, rate-limit load, logs |
| 10 to 15 | Control-plane API and data model |
| 15 to 25 | High-level design and request pipeline |
| 25 to 33 | Deep dive: auth and rate limiting at scale |
| 33 to 41 | Resilience and config rollout |
| 41 to 45 | Multi-region, mesh, trade-offs |

**Common mistakes:** putting business logic in the gateway; calling the auth service on every request; one Redis for all limits with no failure mode; no plan for bad config.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Routing | Plus auth and limits | Plus latency budget, availability, config |
| Estimation | None | Node count | Plus limiter load and logs |
| Architecture | One proxy | Fleet behind LB | Data plane and control plane, discovery |
| Auth | Ignored | Calls auth service | Local JWT, cached keys, identity propagation |
| Rate limiting | Ignored | Central counter | Sharded or local with failure mode |
| Resilience | Ignored | Timeouts | Retry budget, breakers, shedding |
| Operability | Ignored | Logs | Canary config, rollback, observability |

## 12. Concepts used

- [Proxies](../../concepts/04-performance/proxies.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)
- [Circuit breaker and retries](../../concepts/06-transactions-resilience/circuit-breaker.md)
- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Envoy documentation, "Architecture overview". https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/arch_overview
- AWS Builders' Library, "Static stability using Availability Zones". https://aws.amazon.com/builders-library/static-stability-using-availability-zones/
- Netflix Technology Blog, "Open Sourcing Zuul 2". https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3
- Richardson, "Pattern: API Gateway / Backends for Frontends". https://microservices.io/patterns/apigateway.html
