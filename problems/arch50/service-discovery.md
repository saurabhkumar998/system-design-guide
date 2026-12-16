# Design a service discovery system

> Tier: Arch 50 · Difficulty: medium · Concepts: [consensus](../../concepts/03-distributing-data/consensus.md), [load balancing](../../concepts/04-performance/load-balancing.md), [gossip](../../concepts/03-distributing-data/gossip.md), [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md), [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)

**In one line:** let thousands of service instances that come and go every minute find each other: each instance registers itself, callers always know a fresh list of healthy addresses, and the system keeps working even when the registry itself is down.

<!-- anim: sd-flow -->

## 1. Clarify requirements

**Functional**

- Register and deregister instances with name, address, port, metadata (zone, version, weight).
- Health checking: heartbeats from instances, and/or active checks.
- Lookup by service name with filters (zone, version); watch for changes.
- Interfaces for different clients: native API with watches, DNS for legacy clients.

**Non-functional**

- 2,000 services, 100k instances; 10k instance changes per minute during deploys.
- Callers learn about changes within a few seconds.
- Discovery must never be on the request hot path, and a registry outage must not stop traffic.
- Multiple zones and regions.

**Out of scope:** full service mesh (traffic shaping, mTLS), configuration management (mention that the same store is often used).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Registry state | 100k instances × 1 KB | 100 MB, in memory on every registry node |
| Heartbeats | 100k ÷ 5 s | 20k writes per second: too many to commit through consensus one by one |
| Watchers | 100k callers × about 10 dependencies | 1M watches, fan-out on each change |
| Change rate | 10k per minute during deploys | Each change goes to every watcher of that service |
| Fan-out | 170 changes per second × 500 watchers | About 85k notifications per second |

<!-- anim: sd-ttl -->

## 3. API design

```text
PUT  /v1/services/{name}/instances/{id}   {address, port, zone, version, weight, lease_ttl: 10s}
PUT  /v1/sessions/{lease}/renew           (heartbeat; one per agent, covering many instances)
DELETE /v1/services/{name}/instances/{id}
GET  /v1/services/{name}?zone=a&healthy=true&index=4211&wait=30s   (blocking query / watch)
     -> {instances: [...], index: 4219}

DNS: payments.service.local  A/SRV records, TTL 5 s
```

Watches use a version index: "tell me when the list changes after version 4211", so a client that reconnects never misses a change.

## 4. Data model

```mermaid
erDiagram
    SERVICE {
        string name PK
        json defaults "ports, checks"
    }
    INSTANCE {
        string instance_id PK
        string service FK
        string address
        int port
        string zone
        string version
        int weight
        string health "passing, warning, critical"
        bigint lease_id
        bigint modify_index
    }
    LEASE {
        bigint lease_id PK
        string agent_node
        timestamp expires_at
    }
    SERVICE ||--o{ INSTANCE : has
    LEASE ||--o{ INSTANCE : keeps_alive
```

## 5. High-level design

```mermaid
flowchart TB
    subgraph Node[Each host]
      AG[Local agent<br/>health checks, cache, DNS]:::edge
      I1[Instance payments-7]:::svc --> AG
      CL[Caller: checkout]:::svc --> AG
    end
    AG -->|register, batched heartbeats| SRV[Registry servers<br/>Raft cluster per region]:::edge
    SRV -->|watch events| AG
    AG <-.gossip: node liveness.-> AG2[Other agents]:::edge
    SRV <-.WAN federation.-> SRV2[Registry in other region]:::edge
    CL -->|direct connection, client-side LB| P2[payments-9 on another host]:::svc
    LEG[Legacy app]:::client -->|DNS| AG
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Register, watch, fail

```mermaid
sequenceDiagram
    participant I as New instance
    participant A as Local agent
    participant R as Registry
    participant C as Caller agent
    I->>A: ready on port 8080
    A->>R: register payments-11 under agent lease
    R->>R: commit through Raft, index 4219
    R-->>C: watch fires, payments list changed
    C->>C: update local endpoint cache
    Note over A: host dies, heartbeats stop
    R->>R: lease expires, remove instances
    R-->>C: watch fires, payments-11 removed
```

1. An instance becomes ready; the local agent registers it with the registry, under the agent's lease.
2. Callers' agents hold watches on the services they need and keep a local cache; calls go directly to instances with client-side load balancing.
3. Agents run health checks locally and report only changes; node liveness spreads by gossip, which scales better than central heartbeats.
4. Lost heartbeats expire the lease and remove the instances; watchers update.
5. Failure path: if the registry is down, agents serve the last known lists (stale but working); callers' own timeouts and retries cover instances that died in the meantime.

## 6. Deep dives

### Deep dive 1: consistency vs availability for discovery

- The registry's own state is usually kept by consensus (Consul, etcd, ZooKeeper): simple and correct, but it becomes unavailable without a majority.
- Discovery data is naturally soft state; Netflix's Eureka chose an AP design (peer replication, clients cache, "self-preservation" when too many heartbeats vanish at once) because a stale list beats no list.
- Either way, **clients must cache** and keep working when the registry is unreachable. Static stability is the requirement that matters most.

<!-- anim: cap-partition -->

### Deep dive 2: health checking at scale

<!-- anim: gossip-sim -->

- Central heartbeats from 100k instances are heavy; push checks to local agents and report state changes only; detect dead nodes by gossip (SWIM-style failure detection).
- Combine signals: instance self-reported readiness, agent checks, and caller-observed failures (outlier ejection in the client), which react fastest.
- Avoid mass deregistration during a network blip: require several missed beats, and pause expirations if a large share fails at once (likely a registry-side problem).
- Graceful shutdown: deregister first, keep serving in-flight requests, then stop.

### Deep dive 3: client-side vs server-side discovery

| Pattern | How | Pros | Cons |
| --- | --- | --- | --- |
| Client-side | Caller gets the list and picks an instance | No extra hop, smart balancing | Logic in every client (or sidecar) |
| Server-side | Caller hits a load balancer that knows the list | Simple clients | Extra hop, LB must scale |
| DNS | Name resolves to instance IPs | Universal | Caching, TTLs ignored, no metadata |
| Platform (Kubernetes) | Endpoints from pod readiness, kube-proxy or mesh | Built in | Cluster-scoped; cross-cluster needs more |

<!-- anim: lb-health -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::svc --> D1[Static config or DNS]:::edge
    end
    subgraph X100[100x]
      C2[Clients with local agents and caches]:::svc --> R2[Raft registry per region]:::edge
      R2 <-.federation.-> R3[Other regions]:::edge
      C2 <-.gossip.-> C3[Peers]:::svc
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Heartbeat write load | Many instances | Agent-batched leases, gossip for liveness |
| Watch fan-out | Large services, many watchers | Agents as watch multiplexers, delta updates |
| Registry outage | Lost quorum | Client caches, static stability |
| Stale DNS | Clients cache too long | Short TTLs, native API for new code |
| Cross-region lookups | Global services | Per-region registries, federation, prefer local zone |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Local agents | Every instance talks to the registry | Batching, caching, local DNS |
| Client caches, stale allowed | Lookup per request | Off the hot path, survives outages |
| Lease-based expiry | Explicit deregistration only | Crashes clean themselves up |
| Client-side balancing | Central load balancer | No extra hop |
| Per-region registry | One global cluster | Latency and failure isolation |

## 9. Senior signals

- Keeps discovery off the request path and makes clients cache.
- Discusses CP vs AP for the registry and why stale is fine.
- Handles health at scale with agents, gossip and caller-side detection.
- Covers graceful shutdown and mass-expiry protection.
- Compares client-side, server-side and DNS discovery.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify scale, change rate, freshness, interfaces |
| 5 to 10 | Estimate heartbeats, watches, fan-out |
| 10 to 15 | API with leases and watches |
| 15 to 25 | Architecture: agents, registry, caches |
| 25 to 33 | Health checking and failure detection |
| 33 to 40 | Consistency choices, outages, static stability |
| 40 to 45 | Discovery patterns, multi-region, trade-offs |

**Common mistakes:** looking up the registry on every request; no client cache; removing instances on a single missed heartbeat; relying on DNS TTLs being honoured.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Lookup by name | Plus health | Plus freshness, scale, outage behaviour |
| Estimation | None | Instances | Heartbeats, watches, fan-out |
| Registration | Manual | API | Leases, agents, graceful shutdown |
| Health | Ignored | Heartbeats | Agents, gossip, caller-side ejection, mass-expiry guard |
| Consistency | Ignored | CP store | CP vs AP reasoning, client caches |
| Client patterns | Ignored | One pattern | Client-side vs server-side vs DNS |
| Scaling | Ignored | Bigger cluster | Per-region, federation, watch multiplexing |

## 12. Concepts used

- [Consensus](../../concepts/03-distributing-data/consensus.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Gossip](../../concepts/03-distributing-data/gossip.md)
- [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md)
- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)

## References

- HashiCorp Consul documentation, "Architecture" and "Gossip protocol". https://developer.hashicorp.com/consul/docs/architecture
- Netflix, "Eureka" wiki. https://github.com/Netflix/eureka/wiki
- Das, Gupta, Motivala, "SWIM: Scalable Weakly-consistent Infection-style Process Group Membership Protocol", DSN 2002. https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf
- Kubernetes documentation, "Service". https://kubernetes.io/docs/concepts/services-networking/service/
