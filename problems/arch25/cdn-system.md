# Design a CDN

> Tier: Arch 25 · Difficulty: hard · Concepts: [CDN and edge delivery](../../concepts/04-performance/cdn.md), [caching](../../concepts/04-performance/caching.md), [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md), [load balancing](../../concepts/04-performance/load-balancing.md), [multi-region](../../concepts/08-specialised/multi-region.md)

**In one line:** build a network of caching servers in hundreds of cities that serves customers' content close to their users, routes each user to a good location, keeps the origin almost idle, and lets customers change or purge content worldwide in seconds.

<!-- anim: cdn-purge -->

## 1. Clarify requirements

**Functional**

- Customers point a hostname at the CDN; the CDN fetches from their origin on a miss and caches according to HTTP headers and customer rules.
- Serve static files, large video segments, and short-TTL API responses over HTTPS with the customer's certificate.
- Purge by URL, prefix or tag, globally, within seconds.
- Per-customer configuration: cache rules, TLS settings, redirects, headers.
- Logs and analytics per customer.

**Non-functional**

- Low latency: most users within 20 to 30 ms of an edge.
- Very high availability: a PoP failure must reroute users automatically.
- Scale: 100 Tbit/s peak egress, 50 million requests per second, 300 PoPs.
- Origin offload: cache hit ratio above 95% for static content.

**Out of scope:** DDoS scrubbing internals, edge compute runtime, video encoding.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Requests per PoP | 50M req/s ÷ 300 PoPs, uneven | Average about 170k/s, big PoPs over 1M/s |
| Egress per PoP | 100 Tbit/s ÷ 300 | About 330 Gbit/s average, much more in large cities |
| Servers per large PoP | 2 Tbit/s ÷ about 100 Gbit/s per server | About 20 to 40 servers plus headroom |
| Cache per server | Several TB of NVMe plus hundreds of GB of RAM | A PoP holds hundreds of TB |
| Origin traffic at 95% hit ratio | 5% of 100 Tbit/s, reduced further by shields | A few Tbit/s spread across all customers |

Conclusion: the edge is a bandwidth and storage problem; hit ratio decides cost; routing decides latency.

<!-- anim: cdn-hit -->

## 3. API design

```http
PUT /v1/properties/shop-images
{ "hostnames": ["img.shop.com"],
  "origin": { "host": "origin.shop.com", "shield": "ap-south" },
  "cache_rules": [ { "path": "/static/*", "ttl": "365d" }, { "path": "/api/*", "ttl": "10s", "stale_while_revalidate": "60s" } ],
  "tls": { "certificate_id": "cert_88" } }

POST /v1/purge   { "property": "shop-images", "tags": ["product-123"] }
202 { "purge_id": "pg_7", "estimated_seconds": 5 }

GET /v1/purge/pg_7       -> { "status": "done", "pops_confirmed": 300 }
GET /v1/logs?property=shop-images&from=…   # or a log stream to the customer's bucket
```

## 4. Data model

```mermaid
erDiagram
    PROPERTY {
        string property_id PK
        string customer_id
        json hostnames
        json origin
        json cache_rules
        string cert_id
        int config_version
    }
    CACHE_OBJECT {
        string cache_key PK "host + path + selected query and headers"
        bytes body
        timestamp expires_at
        json tags "surrogate keys"
        string etag
    }
    PURGE {
        string purge_id PK
        string property_id
        json selectors
        timestamp created_at
        int pops_confirmed
    }
    POP {
        string pop_id PK
        string city
        string state "active, draining, down"
        int capacity_gbps
    }
    PROPERTY ||--o{ PURGE : requests
```

Customer configuration is small and global: stored centrally and pushed to every edge server. Cached objects live only on edge and shield servers (RAM for hot, NVMe for warm).

## 5. High-level design

```mermaid
flowchart TB
    U[Users]:::client --> DNS[CDN DNS or anycast<br/>latency, health, load maps]:::edge
    DNS --> P1[PoP Chennai<br/>L4 LB, edge cache servers]:::cache
    DNS --> P2[PoP Frankfurt]:::cache
    P1 --> SH1[Shield region ap-south]:::cache
    P2 --> SH2[Shield region eu-central]:::cache
    SH1 --> O[(Customer origin)]:::db
    SH2 --> O
    CP[Control plane<br/>config, purge, certificates]:::svc --> BUS[Global distribution<br/>pub/sub tree]:::queue
    BUS --> P1
    BUS --> P2
    BUS --> SH1
    P1 -.logs.-> LG[Log pipeline<br/>Kafka to analytics]:::queue
    MON[Measurement<br/>RUM and probes]:::svc -.latency maps.-> DNS
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Read path: one request

<!-- anim: cdn-path -->

```mermaid
sequenceDiagram
    participant U as User
    participant E as Edge server
    participant S as Shield
    participant O as Origin
    U->>E: GET img.shop.com/p/123.jpg
    E->>E: cache key, look up RAM then disk
    alt hit and fresh
        E-->>U: 200 from cache
    else miss
        E->>S: GET (collapse duplicate misses)
        alt shield hit
            S-->>E: 200
        else shield miss
            S->>O: GET with If-None-Match
            O-->>S: 200 or 304
        end
        E-->>U: 200, store by Cache-Control
    end
```

1. DNS (or anycast) sends the user to a nearby healthy PoP; an L4 balancer inside the PoP picks a server.
2. Within a PoP, requests for the same object are hashed to the same server (consistent hashing on the cache key), so a PoP holds one copy of each object instead of one per server.
3. On a miss, the server asks the regional shield; simultaneous misses for the same object are collapsed into one fetch.
4. The shield fetches from the origin with conditional headers, so unchanged objects cost a tiny 304.
5. Failure path: if the origin is down, edges serve stale copies (stale-if-error) rather than errors.

### Write path: config change or purge

1. The customer calls the API; the control plane writes the change with a new version.
2. It publishes to a global distribution tree (a fan-out of message brokers per region), which delivers to every server within seconds.
3. Servers apply the change and acknowledge; the API reports progress per PoP.
4. Purges mark matching objects as stale (by tag index) rather than deleting, so they can still be served if the origin fails.

## 6. Deep dives

### Deep dive 1: request routing

| Method | How | Pros | Cons |
| --- | --- | --- | --- |
| DNS-based | Answer with the IP of the best PoP for the resolver's location | Fine-grained control per PoP, load-aware | Resolvers may be far from users; DNS caching slows failover |
| Anycast | Same IP announced from every PoP; BGP routes to the nearest | Simple, automatic failover, absorbs DDoS | Routing is by network distance, not load; harder to steer |
| Hybrid | Anycast for DNS, DNS for HTTP, or regional anycast IPs | Best of both | More moving parts |

The "best" PoP uses latency maps from real-user measurements and probes, PoP health, and current load, so a busy PoP can shed users to a neighbour.

### Deep dive 2: cache efficiency

- **Cache key normalisation:** drop tracking query parameters, sort parameters, include only headers listed in `Vary` that the customer allows.
- **Tiered caching:** edge RAM, edge NVMe, then shield. Shields multiply the effective cache size seen by the origin.
- **Admission and eviction:** don't cache one-hit wonders (admit an object on its second request, using a Bloom filter); evict by LRU variants or TinyLFU.
- **Consistent hashing inside the PoP:** one copy per PoP; very hot objects are replicated to several servers to spread load.
- **Large files:** cache video and downloads in fixed-size ranges (for example 2 MB chunks) so a seek doesn't fetch the whole file.

### Deep dive 3: fast global purge

- Purges go through the same distribution tree as config, with acknowledgements.
- Purge by tag needs an index from tag to cache keys on each server.
- Purge marks objects stale instead of deleting; the next request revalidates with the origin (a cheap 304 if unchanged).
- Versioned URLs remain the best practice for customers: nothing to purge.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> R1[Reverse proxy cache<br/>in one region]:::cache --> O1[(Origin)]:::db
    end
    subgraph X100[100x]
      U2[Users]:::client --> D2[Routing: DNS + anycast]:::edge --> E2[300 PoPs<br/>consistent hashing inside]:::cache --> S2[Regional shields]:::cache --> O2[(Origins)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Distance | Users far from the origin region | PoPs near users |
| Origin load | Many edges missing independently | Shields and request collapsing |
| PoP capacity | Big events, viral content | Load-aware routing, spill to neighbours |
| Cache duplication | Each server caching everything | Consistent hashing within PoP |
| Purge latency | Hundreds of PoPs | Distribution tree, stale marking |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Pull-based caching | Push everything | Customers have huge catalogues; only requested content occupies space |
| Origin shields | Edges go straight to origin | Higher combined hit ratio, origin protection |
| DNS plus anycast routing | One method only | Load steering plus fast failover |
| Mark stale on purge | Delete | Can still serve if the origin is down |
| Consistent hashing in a PoP | Every server caches everything | Multiplies effective cache size |

## 9. Senior signals

- Starts from bandwidth and hit ratio, not just request counts.
- Compares DNS routing and anycast with their failure behaviour.
- Uses shields, request collapsing and stale-if-error to protect origins.
- Knows cache key normalisation and `Vary` pitfalls.
- Designs purge as a global distribution problem with acknowledgements.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify content types, scale, purge needs, HTTPS |
| 5 to 10 | Estimate egress, PoP sizes, origin load at a given hit ratio |
| 10 to 15 | Customer API and config model |
| 15 to 25 | Architecture: routing, PoPs, shields, control plane |
| 25 to 38 | Deep dives: routing, cache efficiency, purge |
| 38 to 45 | Failures (PoP down, origin down), trade-offs |

**Common mistakes:** forgetting how users reach a PoP; no shield tier; ignoring cache key design; purging by deleting everywhere with no acknowledgement.

## 11. Self-scoring rubric

Score 0 to 2 per line. 13 or more out of 16 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Static files | Plus HTTPS and purge | Plus config, logs, latency and offload targets |
| Estimation | None | Requests | Bandwidth, PoP sizing, origin load |
| Routing | Not covered | DNS or anycast | Both compared, load and health aware |
| Cache hierarchy | Edge only | Edge and origin | Edge tiers, shields, collapsing |
| Cache efficiency | None | TTLs | Key normalisation, admission, hashing inside PoP |
| Purge and config | None | Purge API | Global distribution with acks, tags, stale marking |
| Failures | None | PoP failure | PoP, origin, control-plane failures |
| Communication | Interviewer drove | Structured | Led with numbers |

## 12. Concepts used

- [CDN and edge delivery](../../concepts/04-performance/cdn.md)
- [Caching patterns](../../concepts/04-performance/caching.md)
- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)
- [Bloom filter](../../concepts/08-specialised/bloom-filter.md) (cache admission)
- [Multi-region and disaster recovery](../../concepts/08-specialised/multi-region.md)

## References

- Nygren, Sitaraman and Sun, "The Akamai Network: A Platform for High-Performance Internet Applications", ACM SIGOPS 2010. https://dl.acm.org/doi/10.1145/1842733.1842736
- Cloudflare blog, "Load Balancing without Load Balancers" (anycast and Unimog). https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/
- Cloudflare blog, "Instant Purge: invalidating cached content in under 150 ms". https://blog.cloudflare.com/instant-purge/
- Maggs and Sitaraman, "Algorithmic Nuggets in Content Delivery", ACM SIGCOMM CCR 2015. https://dl.acm.org/doi/10.1145/2805789.2805800
