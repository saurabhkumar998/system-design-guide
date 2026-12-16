# Design a load balancer

> Tier: Arch 25 · Difficulty: medium to hard · Concepts: [load balancing algorithms](../../concepts/04-performance/load-balancing.md), [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md), [proxies](../../concepts/04-performance/proxies.md), [network protocols](../../concepts/01-foundations/network-protocols.md), [consensus](../../concepts/03-distributing-data/consensus.md)

**In one line:** build the system that sits in front of every service: it accepts millions of connections on a few public addresses, spreads them across healthy backends, survives the failure of any of its own machines, and never becomes the bottleneck.

The concept page covers algorithms. This problem asks you to design the balancer itself: how traffic reaches it, how its fleet stays consistent, how it learns about backends, and how it fails safely.

<!-- anim: lbp-path -->

## 1. Clarify requirements

**Functional**

- Expose virtual IPs (VIPs) for services; spread TCP connections (layer 4) and HTTP requests (layer 7) across backend pools.
- Health checks, connection draining, weighted and least-requests balancing.
- Layer 7: TLS termination, routing by host and path, header rewrites, retries.
- Configuration API: create VIPs, pools, routes; changes apply in seconds.

**Non-functional**

- Scale: 10 million concurrent connections, 1 million HTTP requests per second, 100 Gbit/s of traffic.
- Availability 99.999% for the data plane: losing any single machine must not drop traffic.
- Added latency under 1 ms at p99.
- Existing connections survive balancer and backend changes wherever possible.

**Out of scope:** DDoS scrubbing at the network edge, global DNS (covered as context), the backends themselves.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| L7 proxies | 1M req/s ÷ 30k per proxy, plus TLS handshakes, plus 50% headroom | About 50 to 80 proxies |
| L4 nodes | Inbound only with direct server return: 100 Gbit/s total, roughly 10% inbound | 10 Gbit/s inbound, 2 to 4 nodes plus spares |
| Connection state | 10M connections × about 200 bytes | About 2 GB spread across L4 nodes |
| Config size | 10,000 backends × few hundred bytes | Small, a few MB, replicated to every node |

Conclusion: the L7 tier does the expensive work (TLS, HTTP parsing) and scales horizontally; the L4 tier is a thin, fast, stateless-as-possible spreader.

<!-- anim: lbp-capacity -->

## 3. API design

```http
PUT /v1/vips/checkout-public
{ "ip": "203.0.113.10", "ports": [443], "protocol": "tcp", "l7_pool": "edge-proxies" }

PUT /v1/routes/checkout
{ "host": "shop.example.com", "path_prefix": "/checkout",
  "pool": "checkout-v2", "algorithm": "least_request",
  "timeouts": { "connect_ms": 200, "request_ms": 3000 },
  "retries": { "attempts": 1, "on": ["connect-failure", "503"] } }

PUT /v1/pools/checkout-v2/members/10.2.3.4:8080   { "weight": 100, "zone": "az-1" }
POST /v1/pools/checkout-v2/members/10.2.3.4:8080/drain
GET  /v1/pools/checkout-v2/health
```

## 4. Data model

```mermaid
erDiagram
    VIP {
        string vip_id PK
        string ip
        string ports
        string l7_pool
    }
    ROUTE {
        string route_id PK
        string host
        string path_prefix
        string pool_id
        string algorithm
        json timeouts_retries
    }
    POOL {
        string pool_id PK
        string health_check "path, interval, thresholds"
    }
    MEMBER {
        string pool_id PK
        string address PK
        int weight
        string zone
        string state "active, draining, unhealthy"
    }
    VIP ||--o{ ROUTE : serves
    ROUTE }o--|| POOL : targets
    POOL ||--o{ MEMBER : contains
```

Configuration lives in a strongly consistent store (etcd) owned by the control plane, with versions. Every data-plane node holds a full copy in memory and keeps serving with its last good copy if the control plane is unreachable.

## 5. High-level design

```mermaid
flowchart TB
    U[Clients]:::client --> DNS[GeoDNS or anycast<br/>picks a region]:::edge --> RT[Edge routers<br/>ECMP across L4 nodes]:::edge
    RT --> L4A[L4 node<br/>Maglev hashing, conn table]:::edge
    RT --> L4B[L4 node]:::edge
    L4A --> P1[L7 proxy<br/>TLS, routing, retries]:::edge
    L4A --> P2[L7 proxy]:::edge
    L4B --> P1
    L4B --> P2
    P1 --> S1[Service pool A]:::svc
    P2 --> S2[Service pool B]:::svc
    S1 -.direct server return for L4-only VIPs.-> U
    CP[Control plane<br/>config API, health aggregation]:::svc --> ETCD[(etcd<br/>versioned config)]:::db
    CP -.push config.-> L4A
    CP -.push config.-> P1
    P1 -.health checks.-> S1
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Data path: one HTTPS request

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Router
    participant L as L4 node
    participant P as L7 proxy
    participant B as Backend
    C->>R: TCP SYN to VIP
    R->>L: ECMP by 5-tuple
    L->>L: Maglev lookup, store in conn table
    L->>P: forward (encapsulated)
    C->>P: TLS handshake, then GET /checkout
    P->>P: match route, pick backend by least requests
    P->>B: request over a pooled keep-alive connection
    B-->>P: 200
    P-->>C: 200
```

### Control path: a config change

1. An engineer updates the `checkout` route through the API; the control plane validates it and writes a new version to etcd.
2. Data-plane nodes watch for changes (or the control plane pushes), receive the new version and apply it atomically without dropping connections.
3. Nodes report the version they run; the control plane rolls out risky changes to a few nodes first and stops if error rates rise.
4. Failure path: if etcd or the control plane is down, nodes keep the last good config. The data plane never depends on the control plane being up.

## 6. Deep dives

### Deep dive 1: getting traffic to the balancer without a single point of failure

- **ECMP and BGP:** every L4 node announces the VIP to the routers, which spread packets across them by hashing the 5-tuple. A failed node withdraws its route and traffic shifts within seconds.
- **Consistent hashing at L4 (Maglev):** all L4 nodes compute the same backend for a 5-tuple from the same backend list, so when packets of an existing connection land on a different L4 node (after one fails or is added), it still picks the same proxy. A small connection table handles the rare case where the backend list changed mid-connection.
- **Direct server return:** proxies reply to clients directly, so the L4 tier carries only inbound traffic, usually a small fraction of bytes.
- **Smaller setups:** an active-passive pair sharing a floating IP (keepalived, VRRP) or simply a cloud load balancer.

### Deep dive 2: health checking at scale

- 80 proxies × 10,000 backends × one check every 5 seconds is 160,000 checks per second, mostly wasted. Options: each proxy checks only a subset and shares results through the control plane; or a dedicated health-check service aggregates results; plus passive outlier detection from real traffic.
- Avoid flapping with thresholds (3 failures to mark down, 2 successes to mark up).
- **Fail open:** if more than, say, 50% of a pool looks unhealthy at once, the checker is more likely broken than the backends, so keep sending traffic to all of them (Envoy calls this the panic threshold).

### Deep dive 3: algorithms and stickiness

- Per-request least requests with power of two choices at L7 (see [Load balancing](../../concepts/04-performance/load-balancing.md)), with slow start for new backends.
- Zone awareness: prefer backends in the same availability zone to cut latency and cross-zone cost, spill over when a zone is short of capacity.
- Stickiness for WebSockets and stateful backends through a cookie or a consistent hash on a user id, with bounded loads.
- Retry budgets so the balancer's own retries can't amplify an outage.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::client --> N1[Pair of nginx boxes<br/>keepalived floating IP]:::edge --> B1[Backends]:::svc
    end
    subgraph X100[100x]
      C2[Clients]:::client --> A2[Anycast VIPs, several regions]:::edge --> L42[L4 tier ECMP + Maglev]:::edge --> L72[L7 proxy fleet per zone]:::edge --> B2[Backends]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| One balancer box | Its CPU or NIC limit, or its failure | Active-passive pair, then ECMP fleet |
| TLS CPU | Many new connections | Session resumption, keep-alive, more L7 nodes, modern ciphers |
| Health-check load | Large pools × many proxies | Subsetting, shared health service, passive checks |
| Config propagation | Thousands of nodes | Versioned push with incremental updates (xDS), staged rollout |
| Connection resets on scale events | Adding or removing nodes | Consistent hashing plus connection tables, draining |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Two tiers (L4 then L7) | L7 only | L4 spreads load cheaply and lets the L7 fleet scale and fail independently |
| Maglev-style consistent hashing at L4 | Round robin at L4 | Connections survive L4 node changes |
| Direct server return | All traffic back through L4 | Responses are most of the bytes |
| Data plane keeps last good config | Fetch config on demand | Control-plane outages can't take down traffic |
| Least requests with two choices at L7 | Round robin | Handles slow backends without global state |

## 9. Senior signals

- Separates data plane from control plane and makes the data plane independent of the control plane's availability.
- Explains how traffic reaches the balancer (DNS, anycast, ECMP) and how the balancer itself avoids being a single point of failure.
- Knows why consistent hashing matters at L4 for connection stability.
- Sizes TLS work, not just request count.
- Health checks with thresholds, outlier detection and a panic threshold.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify L4 vs L7, scale, availability target |
| 5 to 10 | Estimate proxies, bandwidth, connections |
| 10 to 15 | Config API and data model |
| 15 to 25 | Two-tier design, data path and control path |
| 25 to 38 | Deep dives: ECMP and Maglev, health checking, algorithms |
| 38 to 45 | Scaling, failure drills, trade-offs |

**Common mistakes:** a single balancer box with no redundancy plan; ignoring how clients reach the balancer; health checks that empty the pool on a checker bug; forgetting TLS cost.

## 11. Self-scoring rubric

Score 0 to 2 per line. 13 or more out of 16 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | None | L7 features | L4 and L7, availability and latency targets |
| Estimation | None | Requests per second | Requests, TLS handshakes, bandwidth, connections |
| Architecture | One box | Redundant pair | Two tiers with ECMP |
| Data vs control plane | Mixed | Mentioned | Separated, last-good-config behaviour |
| Connection stability | Ignored | Sticky tables | Consistent hashing plus tables and draining |
| Health checking | Basic | Thresholds | Subsetting, outlier detection, panic threshold |
| Algorithms | Round robin | Least connections | Two choices, zone awareness, slow start, retry budgets |
| Failure drills | None | One | Node, zone, control-plane failures covered |

## 12. Concepts used

- [Load balancing algorithms](../../concepts/04-performance/load-balancing.md)
- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)
- [Proxy and reverse proxy](../../concepts/04-performance/proxies.md)
- [Network protocols](../../concepts/01-foundations/network-protocols.md)
- [Consensus and coordination](../../concepts/03-distributing-data/consensus.md) (etcd for config)

## References

- Eisenbud et al., "Maglev: A Fast and Reliable Software Network Load Balancer", NSDI 2016. https://research.google/pubs/maglev-a-fast-and-reliable-software-network-load-balancer/
- GitHub Engineering, "GLB: GitHub's open source load balancer". https://github.blog/engineering/infrastructure/glb-director-open-source-load-balancer/
- Envoy documentation, "Panic threshold" and "Outlier detection". https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/panic_threshold
- Meta Engineering, "Open-sourcing Katran, a scalable network load balancer". https://engineering.fb.com/2018/05/22/open-source/open-sourcing-katran-a-scalable-network-load-balancer/
