# Load balancing algorithms

> Module 4: Performance and traffic · Depth: deep dive · Used in: almost every problem, plus [URL shortener](../../problems/arch25/url-shortener.md), API gateway, chat (sticky WebSocket connections), video streaming, rate limiter

**In one line:** spread requests across a pool of identical servers so no single one is overloaded, and quietly route around the ones that are slow or dead.

<!-- anim: lb-sim -->

## 1. The problem it solves

One server has a ceiling: a fixed number of cores, a fixed amount of memory and a fixed number of open connections. Once traffic passes that ceiling, the only way forward is more servers, and the moment there is more than one server, something has to decide which one gets each request. That something is the load balancer.

It solves three problems at once:

- **Capacity:** ten servers can handle roughly ten times the traffic of one, if the work is spread evenly.
- **Availability:** when a server crashes, the balancer stops sending it traffic, so users do not see the failure.
- **Operability:** you can deploy, resize or replace servers one at a time behind a single stable address.

The interesting part is "evenly". Requests are not all the same size, servers are not always equally fast, and some clients need to keep talking to the same server. The algorithm is how the balancer copes with that.

## 2. Intuition

Picture the checkout lanes in a supermarket. A store manager sending each new customer to the next lane in turn (round robin) works fine until one cashier is slow, or one customer has a full trolley. Then that lane's queue grows while the others sit idle. A smarter manager looks at the queues and sends each customer to the shortest one (least connections). An even cheaper trick that works almost as well: glance at just two random lanes and pick the shorter (power of two choices). And if a cashier goes home sick, the manager stops sending people to that lane (health checks).

## 3. How it works

### Layer 4 vs layer 7

A load balancer can work at two levels of the network stack, and the choice decides what it can see.

| | Layer 4 (transport) | Layer 7 (application) |
| --- | --- | --- |
| Sees | IP addresses and ports, TCP or UDP | Full HTTP: path, headers, cookies, body |
| Decision made | Once per connection | Per request (several per connection with keep-alive or HTTP/2) |
| Can do | Very fast forwarding, millions of connections, any protocol | Route `/api` and `/images` to different pools, terminate TLS, retries, header rewrites, auth, rate limits |
| Cost | Very cheap, often done in kernel or hardware | More CPU per request; TLS termination is the biggest cost |
| Examples | AWS NLB, Google Maglev, Linux IPVS, HAProxy in TCP mode | AWS ALB, nginx, Envoy, HAProxy in HTTP mode |

A common large setup uses both: a layer 4 tier at the edge spreads connections across a fleet of layer 7 proxies, which then make the per-request routing decisions.

### The algorithms

| Algorithm | How it picks | Good at | Weak at |
| --- | --- | --- | --- |
| Round robin | Next server in the list, in turn | Simple, even spread when requests and servers are alike | Ignores load; a slow server keeps getting its full share |
| Weighted round robin | Like round robin, but a server with weight 2 gets twice the turns | Mixed server sizes | Weights are static, so it still ignores live load |
| Random | Any server at random | No shared state, so many balancers can run independently | Short-term clumping |
| Least connections | Server with the fewest open requests right now | Requests of very different lengths; a slow server naturally gets less | Needs an accurate live count; many independent balancers all pick the same idle server ("herding") |
| Least response time | Weighs open requests and recent latency | Uneven hardware or noisy neighbours | More state; sensitive to measurement noise |
| Power of two choices | Pick two servers at random, send to the less loaded one | Nearly as good as least connections with very little state; avoids herding | Slightly worse than a perfect global view |
| IP hash | Hash of the client IP picks the server | Same client lands on the same server without cookies | Uneven if a few IPs (corporate NAT) send most traffic; reshuffles when servers change |
| Consistent hash (on a key) | Hash ring keyed by user id, cache key or session | Cache affinity: the same key always hits the same server, and adding a server only moves about 1/N of keys | Hot keys overload one server; needs bounded loads to stay balanced |

Why power of two choices works so well: with purely random placement, the busiest of N servers ends up with about log N / log log N times the average load. Checking just two servers and taking the lighter cuts that to about log log N. That is an exponential improvement from one extra comparison, and it needs no global coordination, which is why Envoy, Nginx and many service meshes offer it.

### Health checks

- **Active checks:** the balancer calls `GET /healthz` on each server every few seconds. A server is marked down after, say, 3 failures in a row and back up after 2 successes, so one slow response does not flap it in and out.
- **Passive checks (outlier detection):** the balancer watches real traffic. A server returning many 5xx responses or timing out is ejected for a while, even if its health endpoint still says "ok".
- **Liveness vs readiness:** liveness means "the process is running"; readiness means "I can serve traffic now" (connected to the database, caches warmed). Route only to ready servers.

A health endpoint should not check every downstream dependency deeply. If it does, a database blip makes every server report unhealthy at once, and the balancer removes the whole pool.

### Sticky sessions

Sometimes a client must keep hitting the same server: a WebSocket connection, an in-memory shopping cart, or a server-side session. The balancer can pin the client with a cookie it sets, or by hashing the client IP. Stickiness works against balance (a server can't shed a heavy user) and against availability (the session is lost when that server dies). The better design is to keep servers stateless and store sessions in Redis or a database, so any server can serve any request.

### Avoiding a single point of failure

The balancer itself must not become the one box that takes everything down.

- Run at least two balancers, either active-passive sharing a floating virtual IP (VRRP, keepalived) or active-active.
- Spread traffic across several balancers with DNS (several A records) or anycast (one IP announced from many locations, used by CDNs and Google's front end).
- Cloud load balancers (AWS ALB and NLB, Google Cloud Load Balancing) are already a managed, replicated fleet.

## 4. Architecture diagram

A typical internet-facing setup with global DNS, a layer 4 tier, a layer 7 tier and several backend pools:

```mermaid
flowchart TB
    U[Users]:::client --> DNS[GeoDNS or anycast<br/>picks a region]:::edge
    DNS --> L4A[L4 load balancer<br/>region A]:::edge
    DNS --> L4B[L4 load balancer<br/>region B]:::edge
    L4A --> P1[L7 proxy 1<br/>TLS, routing]:::edge
    L4A --> P2[L7 proxy 2<br/>TLS, routing]:::edge
    P1 --> API[API pool<br/>least requests]:::svc
    P2 --> API
    P1 --> IMG[Image pool<br/>round robin]:::svc
    P2 --> WS[WebSocket pool<br/>sticky by user id]:::svc
    API --> DB[(Database)]:::db
    WS --> R[(Redis<br/>sessions)]:::cache
    L4B --> P3[L7 proxies<br/>region B]:::edge
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

Inside a microservice system there is a second kind of balancing: **client-side load balancing**. Each service keeps a list of healthy instances of the services it calls (from a registry such as Consul or Kubernetes endpoints) and picks one itself, often through a sidecar proxy like Envoy. That removes a central hop between services.

## 5. Workflow

### Happy path: one HTTPS request

```mermaid
sequenceDiagram
    participant C as Client
    participant L as L7 load balancer
    participant S1 as Server 1
    participant S2 as Server 2
    C->>L: TLS handshake, then GET /orders/42
    Note over L: TLS terminated here<br/>route by path to the orders pool
    L->>L: pick by least requests<br/>S1 has 3 open, S2 has 7
    L->>S1: GET /orders/42 plus X-Forwarded-For
    S1-->>L: 200 OK
    L-->>C: 200 OK
```

### Failure path: a server dies mid-traffic

1. Server 3 stops answering. Requests already sent to it time out.
2. Passive checks see the timeouts within a second and eject server 3. Active checks confirm after three failed probes.
3. The balancer retries idempotent requests (GET, or POST with an idempotency key) once on another server. Non-idempotent requests return an error to the client, which can retry.
4. Servers 1, 2 and 4 now carry the full load. If they were running at 80% before, they are now at about 107%, and latency climbs. This is why capacity is planned with N+1 or N+2 spare servers.

<!-- anim: lb-health -->

## 6. Animation and simulator

The simulator at the top of the page sends a stream of requests to four servers. Try this:

1. Leave round robin selected and tick "Server 2 becomes slow". Watch its queue turn red and the p99 latency climb, because round robin keeps giving it a quarter of the work.
2. Switch to least connections or power of two choices. The queue on server 2 drains and p99 drops, because the algorithm sees the queue and routes around it.
3. Tick "Server 4 fails its health check" to see the remaining servers absorb its share.

The stepper above shows health checks removing a dead server and a rolling deploy with connection draining.

## 7. Variants and trade-offs

### Where the balancing happens

| Option | How it works | Pros | Cons |
| --- | --- | --- | --- |
| DNS load balancing | DNS returns different IPs per lookup or per region | No extra hop; global | Clients and resolvers cache answers, so failover takes minutes; no awareness of server load |
| Dedicated balancer (hardware or cloud) | All traffic goes through a balancer tier | Central control, TLS, health checks, observability | Extra hop; the tier must be made redundant |
| Client-side (in the caller or a sidecar) | Each caller picks an instance from a registry | No central hop; per-caller smart routing | Every client needs the logic; harder for public clients |
| Anycast | Same IP announced from many sites; routing sends users to the nearest | Fast, automatic failover between sites | Needs your own network and BGP; connections can move if routes change |

### Stateless vs sticky backends

| | Stateless servers | Sticky sessions |
| --- | --- | --- |
| Balance | Any algorithm works | Constrained; heavy users stay put |
| Server failure | Clients just land elsewhere | Sessions on that server are lost |
| Scaling down | Drain and remove freely | Must wait for sessions to end |
| When you need it | Default for HTTP APIs | WebSockets, game servers, in-memory caches keyed per user |

## 8. Numbers to remember

| Item | Rough value |
| --- | --- |
| nginx or HAProxy on one modern box | Tens of thousands of HTTPS requests per second; far more for plain TCP |
| Cloud L4 balancer | Millions of requests per second, scales automatically |
| Extra latency added by an L7 hop in the same data centre | About 0.1 to 1 ms |
| TLS handshake (new connection) | 1 to 2 round trips; why keep-alive and connection reuse matter |
| Typical health check | Every 5 to 10 s, 2 to 3 failures to mark down |
| Connection draining timeout | 30 to 300 s |
| Load on survivors after losing 1 of N servers | N / (N - 1) times; 1 of 4 means 33% more each |

## 9. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Slow server under round robin | Its queue grows; p99 latency for everyone rises | Least connections or power of two choices; outlier ejection |
| Herding | Many balancers see the same idle server and all send to it | Power of two choices instead of global least connections |
| Health check too deep | A shared dependency blips and all servers fail checks; the pool is emptied | Shallow liveness check; fail open if every server looks dead |
| Retry storm | Balancer and clients both retry, multiplying load on a struggling pool | Retry budgets (for example at most 10% extra), backoff with jitter, circuit breakers |
| New server flooded | A fresh instance with cold caches gets its full share immediately | Slow start: ramp its weight up over a minute |
| Hot key with hash-based routing | One celebrity user or cache key overloads one server | Consistent hashing with bounded loads, or split the hot key |
| Balancer is a single box | It fails and takes the whole site down | Redundant pair with floating IP, or a managed balancer |

## 10. Used in practice

- **Google Maglev:** a software layer 4 balancer that runs on ordinary servers. It uses its own consistent hashing so that packets of one connection reach the same backend even when the balancer fleet changes.
- **Envoy:** the proxy inside many service meshes. Its default for HTTP is least requests implemented with power of two choices, with outlier detection to eject bad hosts.
- **AWS:** Application Load Balancer (layer 7, path and host routing, round robin or least outstanding requests) and Network Load Balancer (layer 4, flow hash, very high throughput).
- **GitHub GLB and Facebook Katran:** layer 4 balancers built for very high packet rates, with consistent hashing so connections survive balancer changes.

## 11. In the interview

**When to bring it up:** as soon as you have more than one app server, which is in almost every design. Draw it once, name the algorithm and move on. Spend more time only when the problem has long-lived connections (chat, gaming), very uneven request costs, or cache affinity needs.

**30-second explanation:** "Traffic comes in through a managed layer 7 load balancer that terminates TLS and routes by path. App servers are stateless, with sessions in Redis, so I use least outstanding requests, which handles a slow instance better than round robin. Health checks pull a dead instance out within seconds, and I keep about 30% headroom so losing one server doesn't overload the rest. The balancer tier itself is redundant across availability zones."

**Follow-ups interviewers ask:**

- What if the load balancer fails? (Redundant pair or managed service across zones; DNS or anycast in front.)
- Layer 4 or layer 7? (Layer 7 when you need path routing, TLS termination or per-request balancing; layer 4 for raw throughput or non-HTTP traffic.)
- How do you balance WebSocket connections? (Balance at connect time with least connections, keep them sticky, store presence in a shared store, and rebalance by asking clients to reconnect slowly during deploys.)
- How do you deploy without dropping requests? (Draining, readiness checks, slow start, rolling or blue-green deploys.)

## 12. Practice

<details><summary>Q1. You have 10 app servers behind round robin. One has a failing disk and is 10 times slower than the others. What do users see, and what do you change?</summary>

About 10% of requests land on the slow server, so the p90 latency looks fine but p95 and p99 jump. Its queue also grows, so its requests get slower over time and may time out. Switch to least outstanding requests or power of two choices so the slow server automatically gets less work, and enable outlier detection so it is ejected once its error or latency rate crosses a threshold. Then alert on it so someone replaces the disk.

</details>

<details><summary>Q2. A chat service keeps one WebSocket per user. After a deploy, all new connections pile onto the two servers that restarted first. Why, and how do you fix it?</summary>

Clients that were disconnected all reconnect at once, and with least connections the freshly restarted, empty servers look the most attractive, so they get almost every reconnect. Long-lived connections never rebalance on their own. Fixes: add jitter to client reconnects, cap connections per server, use slow start on new servers, and roll the deploy gradually so only a small share of clients reconnect at a time.

</details>

<details><summary>Q3. Why would you pick consistent hashing on the user id for a pool of cache servers, rather than least connections?</summary>

The cache servers each hold different data. Routing user 42 to the same server every time means that server has user 42's data warm, so the hit ratio stays high. Least connections would spread user 42 across all servers, so each server holds a cold partial copy. Consistent hashing also means adding or removing a server only remaps about 1/N of users. Add bounded loads or replicate hot keys so one very active user doesn't overload a single server.

</details>

## 13. Related

- Concepts: [Consistent hashing](../03-distributing-data/consistent-hashing.md), proxies and reverse proxies, CDN and edge delivery, circuit breaker, [Scaling from 0 to 1M users](../01-foundations/scaling-0-to-1m.md)
- Problems: load balancer, API gateway, chat system, [URL shortener](../../problems/arch25/url-shortener.md)

## References

- Mitzenmacher, "The Power of Two Choices in Randomized Load Balancing", IEEE TPDS, 2001. https://www.eecs.harvard.edu/~michaelm/postscripts/tpds2001.pdf
- Eisenbud et al., "Maglev: A Fast and Reliable Software Network Load Balancer", NSDI 2016. https://research.google/pubs/maglev-a-fast-and-reliable-software-network-load-balancer/
- Envoy documentation, "Load balancing". https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancing
- AWS documentation, "What is Elastic Load Balancing?". https://docs.aws.amazon.com/elasticloadbalancing/latest/userguide/what-is-load-balancing.html
- Mirrokni, Thorup and Zadimoghaddam, "Consistent Hashing with Bounded Loads", 2016. https://arxiv.org/abs/1608.01350
