# Consistent hashing

> Module 3: Distributing data · Depth: deep dive · Used in: distributed cache, key-value store, CDN, load balancer, chat (routing users to servers), [URL shortener](../../problems/arch25/url-shortener.md)

**In one line:** place servers and keys on the same hash ring and give each key to the next server clockwise, so adding or removing a server moves only about 1/N of the keys instead of nearly all of them.

<!-- anim: hash-ring -->

## 1. The problem it solves

You have N cache or storage servers and need to decide which one holds each key. The obvious rule, `server = hash(key) mod N`, works until N changes. Go from 4 servers to 5 and almost every key maps to a different server: about 80% of keys move. For a cache, that means a sudden wave of misses that can flatten the database. For a storage system, it means copying most of the data across the network. Servers fail and get added all the time, so you need a mapping where a change of N disturbs as little as possible.

## 2. Intuition

Picture a round table with seats numbered around the edge, and a few waiters standing at fixed points around it. Each guest is served by the first waiter clockwise from their seat. If a new waiter joins, they take over only the guests between themselves and the previous waiter; everyone else keeps the same waiter. If a waiter leaves, only their guests move, to the next waiter along.

## 3. How it works

1. Hash each **server** (by name or address) to a position on a ring, for example 0 to 2³² − 1.
2. Hash each **key** to a position on the same ring.
3. A key belongs to the **first server at or after its position**, going clockwise (wrapping around at the end).
4. **Adding a server** takes over only the keys in the arc between it and its predecessor.
5. **Removing a server** hands its keys to its successor. Nothing else moves.

With N servers, a change moves about 1/N of the keys. Compare that with modulo hashing in the simulator above: set "Compare with" to mod N and add a server.

### Virtual nodes

With one point per server, the arcs are uneven: one server can own two or three times its fair share, and when a server leaves, its whole load lands on one neighbour. The fix is **virtual nodes**: each physical server is placed at many points (for example 100 to 256), by hashing `server#0`, `server#1` and so on.

- Load evens out, because each server owns many small arcs instead of one big one.
- When a server leaves, its many arcs are spread over many different successors, so no single neighbour takes all of its load.
- A more powerful server can get more virtual nodes to take a bigger share.

Move the virtual nodes slider in the simulator from 1 to 64 and watch the "busiest server" figure fall towards 1.0.

### Replication on the ring

To keep R copies, a key is stored on the first R **distinct physical** servers clockwise from its position (skipping virtual nodes of a server already chosen). Dynamo and Cassandra call this the key's preference list.

```mermaid
flowchart TB
    K((key k<br/>hash = 0.42)):::client --> S1[Server B at 0.47:<br/>primary owner]:::cache
    S1 --> S2[Server D at 0.61:<br/>replica 2]:::cache
    S2 --> S3[Server A at 0.83:<br/>replica 3]:::cache
    S3 -.->|skip: another vnode of B| SKIP["B, vnode 7, at 0.90"]:::edge
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 4. Architecture: where the ring lives

```mermaid
flowchart TB
    subgraph ClientSide[Option 1: smart client]
      direction TB
      APP1[App with ring<br/>in its client library]:::svc --> N1[(Cache node 1)]:::cache & N2[(Cache node 2)]:::cache & N3[(Cache node 3)]:::cache
    end
    subgraph ProxySide[Option 2: proxy or router]
      direction TB
      APP2[App]:::svc --> PX[Routing proxy<br/>holds the ring]:::edge
      PX --> M1[(Node 1)]:::cache & M2[(Node 2)]:::cache
    end
    CFG[(Membership:<br/>ZooKeeper, etcd or gossip)]:::queue -.-> APP1
    CFG -.-> PX
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

- **Smart clients** (memcached clients with ketama hashing, Cassandra drivers) hold the ring and go straight to the right node: one fewer hop.
- **A proxy or router** (Twemproxy, Envoy, a custom router) holds the ring so clients stay simple.
- **In peer-to-peer stores** (Dynamo, Cassandra) every node knows the ring, learns membership changes by [gossip](gossip.md), and can forward a request to the right owner.

Everyone must agree on the membership list, or two clients will send the same key to different servers.

## 5. Workflow: adding a node to a cache cluster

1. The new node starts empty and is added to the membership list.
2. Clients and routers learn the new list (watch on etcd or ZooKeeper, or gossip) and rebuild the ring.
3. Keys in the arcs the new node now owns start going to it. They miss once and are loaded from the database. Around 1/N of keys move, not most of them.
4. For a storage system (not a cache), the new node first **streams** its arcs' data from the current owners, and only then starts serving reads, so nothing is missing.
5. Failure path: if a node dies, clients detect it (timeouts, health checks or gossip), remove it from the ring, and its keys go to the successors. For a cache, that is a burst of misses on 1/N of keys. With virtual nodes the burst is spread across many servers, and with replicas a copy already exists.

## 6. Variants and trade-offs

| Scheme | How | Pros | Cons |
| --- | --- | --- | --- |
| Modulo hashing | `hash(k) mod N` | Simplest, perfectly even | Changing N moves almost every key |
| Ring with virtual nodes | As above | Minimal movement, even load, easy weighting | Ring metadata; some imbalance remains |
| Rendezvous (highest random weight) hashing | For each key, score every server with `hash(key, server)`, pick the highest | No ring to store; minimal movement; easy R copies (top R scores) | O(N) work per lookup (fine for tens of servers) |
| Jump consistent hash | A short function maps a key to a bucket 0..N−1 | Very fast, no memory, near-perfect balance | Buckets can only be added or removed at the end |
| Fixed hash slots | Keys → a fixed number of slots (Redis Cluster uses 16,384); slots assigned to nodes | Moving data is explicit and controllable per slot | Needs a slot map kept by the cluster |
| Maglev hashing | A lookup table built for even spread and little disruption | Used in load balancers for fast, even connection spreading | More complex to build |

## 7. Numbers to remember

| Item | Value |
| --- | --- |
| Keys moved when going from N to N+1 servers | About 1/(N+1) with a ring; about N/(N+1) with modulo |
| Virtual nodes per server | Often 100 to 256 |
| Load imbalance with about 100 to 200 vnodes | Typically within about ±10% of the average |
| Redis Cluster hash slots | 16,384 |
| Cassandra | Historically 256 tokens per node; newer versions default to 16, with a smarter token allocator |

## 8. Failure modes

| Problem | Cause | Fix |
| --- | --- | --- |
| Uneven load | Too few points on the ring | Virtual nodes; weight by capacity |
| Hot key | One key gets huge traffic; the ring cannot split one key | Replicate hot keys, add a local cache, or split the key |
| Clients disagree on membership | Stale ring in some clients | A single source of membership with watches; version the ring |
| Cascading failure | A dead node's load all lands on one neighbour, which then fails | Virtual nodes spread the load; keep headroom |
| Miss storm on scale-out | Moved keys all miss at once in a cache | Add nodes one at a time at quiet hours; warm the new node |

## 9. Used in practice

- **Amazon Dynamo** (2007) popularised the ring with virtual nodes and preference lists for replication.
- **Apache Cassandra** and **Riak** use token rings; Cassandra drivers route requests to the right replica directly.
- **Memcached clients** (the ketama algorithm) use a ring so adding a cache server does not wipe the cache.
- **Redis Cluster** uses 16,384 fixed hash slots instead of a ring, moved between nodes explicitly.
- **Load balancers** such as Google's Maglev and Envoy's ring-hash and Maglev policies use consistent hashing for session affinity.
- **Discord** routes each guild (server) to a process with a consistent hash ring.

## 10. In the interview

**When to bring it up:** whenever data or traffic is spread over a set of nodes that changes: cache clusters, sharded stores, sticky routing of users to WebSocket servers.

**30-second version:** "Keys are spread across the cache nodes by consistent hashing, with about 200 virtual nodes per server for even load. Adding or losing a node moves only about 1/N of keys, so we don't get a cache-wide miss storm. Each key is stored on the next 3 distinct nodes clockwise for replication. Membership comes from etcd, and clients rebuild the ring when it changes."

**Follow-ups:** Why virtual nodes? What happens to a key's replicas when a node fails? How is this different from Redis Cluster's slots? Consistent hashing doesn't fix a hot key: what does?

## 11. Practice

<details><summary>Q1. A cache tier has 10 nodes with plain modulo hashing. You add 1 node. Roughly what share of keys now miss, and how does consistent hashing change that?</summary>

With modulo, a key keeps its server only if hash mod 10 equals hash mod 11, which holds for about 1 in 11 keys, so roughly 91% of keys move and miss. With consistent hashing, the new node takes about 1/11 of the ring, so about 9% of keys move.

</details>

<details><summary>Q2. One server in a ring with a single point per server has twice the load of the others. Give two fixes.</summary>

Add virtual nodes (for example 150 per server), so each server's share is the sum of many small random arcs and evens out. Or, if the imbalance is caused by one hot key rather than the ring, handle that key specially: replicate it, cache it locally in the clients, or split it into sub-keys.

</details>

<details><summary>Q3. Why does Redis Cluster use 16,384 fixed slots instead of a ring?</summary>

Fixed slots make data movement explicit: the cluster migrates whole slots from one node to another, key by key, while both nodes know exactly which slots are moving, and clients get a redirect for keys in a slot being moved. It keeps the slot-to-node map small and easy to share, and gives operators precise control over balance. The idea is the same: only the moved slots' keys change owner.

</details>

## 12. Related

- Concepts: [sharding](sharding.md), [replication](replication.md), [quorums](quorums.md), [gossip](gossip.md), [caching](../04-performance/caching.md), [load balancing](../04-performance/load-balancing.md)
- Problems: distributed cache, key-value store, CDN, load balancer, chat

## References

- Karger et al., "Consistent Hashing and Random Trees", STOC 1997. https://dl.acm.org/doi/10.1145/258533.258660
- DeCandia et al., "Dynamo: Amazon's Highly Available Key-value Store", SOSP 2007. https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
- Lamping and Veach, "A Fast, Minimal Memory, Consistent Hash Algorithm" (jump hash), 2014. https://arxiv.org/abs/1406.2294
- Eisenbud et al., "Maglev: A Fast and Reliable Software Network Load Balancer", NSDI 2016. https://research.google/pubs/maglev-a-fast-and-reliable-software-network-load-balancer/
- Redis documentation, "Scale with Redis Cluster". https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/
