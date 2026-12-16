# Scaling from 0 to 1M users

> Module 1: Foundations and interview method · Depth: standard · Used in: every problem's "Bottlenecks and scaling" section

**In one line:** grow a system one bottleneck at a time: split tiers, make servers stateless, add caching and a CDN, replicate reads, move slow work to queues, and only then shard and go multi-region.

## 1. The problem it solves

Interviewers often ask "how would this change at 10 times or 100 times the traffic?" They want to see that you know the usual order in which things break and the standard fix for each, and that you do not add complexity before it is needed. This page is the map. Each step is covered in depth on its own page later.

## 2. Intuition

A food stall becomes a restaurant chain in stages. First one cook does everything. Then you hire a cashier so the cook can cook (separate tiers). Then more cooks with a shared order board (stateless servers behind a load balancer). Then you prepare popular dishes ahead (cache) and open pickup counters around town (CDN). Then a central kitchen does slow prep overnight (queues and workers). Only at real scale do you open new kitchens in other cities with their own stock (sharding and regions). Nobody opens the second city on day one.

## 3. How it works

Step through the stages. Parts that are new in each stage are outlined in red.

<!-- anim: scale-journey -->

### The stages and what triggers each

| Stage | Trigger (what you observe) | Change | New problem it creates |
| --- | --- | --- | --- |
| 1. One server | Just starting | App and database on one machine | Single point of failure |
| 2. Separate database | App and database compete for CPU and memory | Database on its own host | Still no redundancy |
| 3. Load balancer and stateless servers | One web server is saturated, or deploys cause downtime | Several app servers behind a load balancer; sessions in a shared store or signed tokens | The database is now the bottleneck |
| 4. Cache and CDN | Database CPU high from repeated reads; slow pages far from the data centre | Redis in front of the database; static and media files on a CDN | Cache invalidation; stale data |
| 5. Read replicas and failover | Reads still too high; need to survive a database failure | Primary for writes, replicas for reads; automatic failover | Replication lag; read-your-own-writes |
| 6. Queues and workers | Slow tasks (email, image processing) hold up requests; traffic spikes | A message queue and a pool of workers | Eventual consistency; retries and duplicates |
| 7. Sharding and multi-region | Writes or data size exceed one primary; global users; region-level outages | Partition data by key; serve from several regions | Cross-shard queries; global consistency; much higher operating cost |

Alongside every stage you also need: **metrics, logs and alerts** (you cannot fix what you cannot see), **automated deploys** with rollback, and **autoscaling** for the stateless tiers.

### What "stateless" means and why it matters

A stateless server keeps nothing between requests that another server would need. Session data, uploaded files and in-memory counters go to shared services (Redis, object storage, the database). Then any server can handle any request, the load balancer can send traffic anywhere, a failed server loses nothing, and you can add or remove servers freely. Almost every scaling step depends on this.

```mermaid
flowchart TB
    subgraph Stateful[Stateful: user is tied to one server]
      direction TB
      U1[User]:::client --> S1[Server 1<br/>session in memory]:::bad
      S1 -.->|server dies:<br/>user logged out| X1[Lost session]:::bad
    end
    subgraph Stateless[Stateless: any server will do]
      direction TB
      U2[User]:::client --> LB[Load balancer]:::edge
      LB --> A[Server 1]:::svc
      LB --> B[Server 2]:::svc
      A & B --> R[(Session store<br/>Redis)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Vertical vs horizontal scaling

| | Scale up (vertical) | Scale out (horizontal) |
| --- | --- | --- |
| How | A bigger machine | More machines |
| Limits | The largest machine you can buy | Coordination and data partitioning |
| Failure | One machine is still a single point of failure | Survives the loss of some machines |
| Complexity | None in the code | Needs stateless design, load balancing, often sharding |
| Use for | Databases, early on (it goes surprisingly far) | Stateless app tiers, caches, any large system |

A modern database server with dozens of cores and hundreds of GB of RAM handles a lot. Scaling up the database first, while scaling out the app tier, is a reasonable and common path.

## 4. Workflow: one request at stage 7

1. GeoDNS returns the address of the nearest healthy region.
2. Static files come from the CDN edge; the API call goes to the region's load balancer.
3. An autoscaled, stateless service handles the call. It checks the cache first.
4. On a miss, it reads from the shard that owns the user's key, chosen by consistent hashing or a lookup table.
5. Writes go to the shard's primary and are replicated to replicas and to the other region.
6. Slow follow-up work (notifications, search indexing) is put on a queue and done by workers.
7. Failure path: if the region fails health checks, DNS and the global load balancer stop sending traffic there, and the other region, holding a full copy, takes over. Writes that had not yet replicated may be lost, which is why the recovery point objective (RPO) must be agreed in advance.

## 5. Variants and trade-offs

| Choice | Option A | Option B |
| --- | --- | --- |
| Sessions | Server-side store (Redis): easy to revoke | Signed tokens (JWT): no lookup, but hard to revoke before expiry |
| Read scaling | Cache: much faster, but invalidation is hard | Read replicas: simpler semantics, but lag and less speed-up |
| Async work | Queue with workers: smooth spikes, retries | Synchronous calls: simpler, but slow and fragile |
| Write scaling | Bigger primary: no code changes | Sharding: near-unlimited, but cross-shard queries and resharding |
| Multi-region | Active-passive: simpler, failover takes time | Active-active: lower latency for all users, but conflict handling |

## 6. Numbers to remember

| Stage | Rough user scale (varies a lot by product) |
| --- | --- |
| One box | Hundreds to low thousands of users |
| Separate database and a few app servers | Tens of thousands |
| Cache, CDN and replicas | Hundreds of thousands to a few million |
| Sharding and multi-region | Tens of millions and up, or strict availability needs |

User counts alone are a poor trigger. Watch the real signals: CPU and memory above about 70% at peak, p99 latency rising, replication lag growing, the database's write rate or size nearing what one node can do.

## 7. Failure modes

- **Scaling the wrong tier:** adding app servers when the database is the bottleneck makes things worse (more connections). Measure first.
- **Connection exhaustion:** many app servers each opening many database connections can exceed the database's limit. Use a connection pooler such as PgBouncer.
- **Hidden state:** a server that writes uploads to local disk or caches sessions in memory breaks when you add a second server.
- **Premature sharding:** sharding a 50 GB database adds months of complexity for no gain.
- **No observability:** without metrics, every scaling step is a guess.

## 8. In the interview

**When to bring it up:** in the wrap-up ("what breaks at 10x?") and whenever the interviewer asks how the design grows. Walk up the stages, but jump straight to the stage that your estimates call for. Do not start a 1-billion-user design from a single server.

**30-second version:** "At 10x, the app tier just autoscales because it's stateless. The first thing to break is database reads, which we already cover with the cache. At 100x, the primary can't take the writes, so we shard by user ID and move to a partitioned store. For global users we add a second region, active-active for reads, with writes going to each user's home region."

## 9. Practice

<details><summary>Q1. A startup's single Postgres server is at 90% CPU, mostly from the same product-page queries. What is the cheapest next step?</summary>

Add a cache for product pages (cache-aside in Redis, with a TTL and delete on update) and put images and scripts on a CDN. Repeated reads are the cheapest load to remove. Read replicas are the next option if the cache is not enough. Sharding is far too early.

</details>

<details><summary>Q2. After adding a second app server, some users are randomly logged out. Why?</summary>

Sessions were stored in the first server's memory. When the load balancer sends a user to the second server, their session is not there. Fix: store sessions in Redis or use signed tokens, making the servers stateless. Sticky sessions would hide the problem but break again whenever a server restarts.

</details>

## 10. Related

- Concepts: [estimation](estimation.md), [caching](../04-performance/caching.md), [load balancing](../04-performance/load-balancing.md), [replication](../03-distributing-data/replication.md), [sharding](../03-distributing-data/sharding.md), [message queues](../05-async-events/message-queues.md), [multi-region](../08-specialised/multi-region.md)
- Problems: every Arch 25 page's "Bottlenecks and scaling" section

## References

- AWS Well-Architected Framework, "Reliability pillar". https://docs.aws.amazon.com/wellarchitected/latest/reliability-pillar/welcome.html
- The Twelve-Factor App, "VI. Processes" (stateless processes). https://12factor.net/processes
- PgBouncer documentation. https://www.pgbouncer.org/
