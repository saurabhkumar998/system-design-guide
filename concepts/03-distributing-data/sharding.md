# Sharding and partitioning

> Module 3: Distributing data · Depth: deep dive · Used in: key-value store, chat, news feed, [URL shortener](../../problems/arch25/url-shortener.md), ride hailing, payment gateway, any system past one database node

**In one line:** split the data into pieces by a key so each node holds and serves only its part; the choice of key decides whether load spreads evenly and which queries stay on one node.

## 1. The problem it solves

One database node has limits: disk size, write throughput, memory for the working set, and the blast radius when it fails. Replicas help with reads, but every replica still holds all the data and every write still goes to one primary. When the data or the write rate outgrows one machine, you split the data itself across machines. This is sharding (also called horizontal partitioning). It is the main tool for scaling writes and storage, and the hardest to undo, so interviewers probe the details: the key, hot spots, cross-shard queries and resharding.

## 2. Intuition

A big library splits its books across several buildings. Split by the first letter of the author's surname and finding one author's books is easy, but the S building is packed while X is empty. Split by a hash of the ISBN and every building holds about the same, but finding "all books by Sharma" means asking every building. Every partitioning scheme is a choice about which questions are cheap.

## 3. How it works

### Choosing the partition key

The partition key (shard key) is the column used to decide where a row lives. A good key:

- **Has high cardinality:** many distinct values, so data can be spread finely (user_id, not country).
- **Spreads load evenly:** no single value gets a large share of reads or writes.
- **Matches the main queries:** the most frequent queries include the key, so they hit one shard.
- **Keeps things that change together on the same shard,** so transactions stay local (all of a user's cart rows).

### The strategies

| Strategy | How | Good for | Problems |
| --- | --- | --- | --- |
| Range | Key ranges per shard: A–F, G–M… or by time | Range scans; ordered data | Hot spots on sequential keys (new IDs, today's date) |
| Hash | `hash(key)` decides the shard, often with [consistent hashing](consistent-hashing.md) | Even spread | Range queries hit every shard |
| Directory (lookup) | A table maps each key or tenant to a shard | Full control; move single tenants | The directory is an extra lookup and a critical dependency |
| Geographic | By user region | Data residency laws; latency | Uneven by population; users who travel |
| Compound | Hash on one part, sort on another: `PRIMARY KEY ((user_id), created_at)` | Spread by user, range by time inside each user | Must be designed around the queries |

Try how strategy and a viral post change the load per shard:

<!-- anim: shard-skew -->

### Routing a request

```mermaid
flowchart TB
    C[Client]:::client --> API[Service]:::svc
    API --> RT{Router:<br/>shard = f of shard key}:::edge
    RT -->|user 17| S1[(Shard 1<br/>users A)]:::db
    RT -->|user 902| S2[(Shard 2<br/>users B)]:::db
    RT -->|user 4410| S3[(Shard 3<br/>users C)]:::db
    MAP[(Shard map<br/>in etcd or ZooKeeper,<br/>or a config service)]:::queue -.-> RT
    S1 --- R1[(replicas)]:::db
    S2 --- R2[(replicas)]:::db
    S3 --- R3[(replicas)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

The router can be a library inside the service, a proxy (Vitess's VTGate, ProxySQL, mongos in MongoDB), or the database itself (Cassandra, DynamoDB, CockroachDB route internally). Each shard is usually also [replicated](replication.md).

### Queries that do not include the shard key

- **Scatter-gather:** send the query to every shard and merge the results. Fine for rare admin queries, terrible for a hot path, because the slowest shard sets the latency and load multiplies by the shard count.
- **Global secondary index:** a separate table partitioned by the other column (for example `email → user_id`), updated on each write (often asynchronously).
- **Denormalise:** keep a second copy of the data partitioned by the other key (messages by conversation and by user).
- **Search or analytics systems** fed by change data capture for flexible queries.

### Cross-shard transactions

A transfer from a user on shard 1 to a user on shard 3 can no longer be one local transaction. Options: choose keys so related data lives together (shard by account group or tenant); use a [distributed transaction or saga](../06-transactions-resilience/distributed-transactions.md); or use a database that does it for you (Spanner, CockroachDB) at extra latency.

### Resharding (rebalancing)

Shards fill up or get hot, so data must move while the system keeps running.

| Approach | How | Notes |
| --- | --- | --- |
| Many small logical shards | Create, say, 1,024 logical shards up front, placed on a few physical nodes; move whole logical shards later | The most common trick; no rehashing of keys |
| Split a range | Split a hot or large range into two (Bigtable, HBase, CockroachDB do this automatically) | Natural for range partitioning |
| Consistent hashing | Add a node; it takes over nearby arcs | Moves about 1/N of data |
| Double the shard count | Each shard splits in two by one more hash bit | Simple but big moves |

A live move usually goes: copy a snapshot, stream ongoing changes (CDC) until caught up, briefly pause writes for that range, switch the routing, resume, then delete the old copy.

## 4. Workflow: moving a logical shard

1. The operator (or an automatic balancer) picks logical shard 37 to move from node A to node D.
2. Node D copies a snapshot of shard 37 from A.
3. D applies the changes A has made since the snapshot, streamed from A's log, until the lag is near zero.
4. Writes for shard 37 are paused for a moment (milliseconds to seconds); D applies the last changes.
5. The shard map is updated: shard 37 → D. Routers pick up the new map (watch or version check).
6. Writes resume on D. A keeps its copy briefly in case of rollback, then deletes it.
7. Failure path: if D fails during the copy, the move is abandoned and shard 37 stays on A, untouched. A router with a stale map that sends a request to A gets a "moved" reply and refreshes its map.

## 5. Variants and trade-offs

| Decision | Option A | Option B |
| --- | --- | --- |
| Range vs hash | Fast range scans; risk of hot spots | Even spread; range queries everywhere |
| App-level sharding vs database-native | Full control (Instagram, early Pinterest on MySQL); you build the tooling | Built-in routing and rebalancing (Cassandra, DynamoDB, Vitess, CockroachDB); less control |
| Few large shards vs many small | Less overhead | Easier, finer rebalancing |
| Shard key = user vs = entity | All of one user's data together: fast "my stuff" | Even spread for huge entities; user queries fan out |

## 6. Numbers to remember

| Item | Rough guide |
| --- | --- |
| Comfortable size of one relational shard | Hundreds of GB to a few TB |
| Logical shards created up front | Often 1,024 to 4,096, far more than physical nodes |
| DynamoDB partition | Up to 10 GB and about 1,000 writes / 3,000 reads per second each; splits automatically |
| Scatter-gather cost | Latency of the slowest shard; load × number of shards |

## 7. Failure modes

| Problem | Cause | Fix |
| --- | --- | --- |
| Hot partition | Skewed key (a celebrity, today's date, a big tenant) | Better key; split hot keys into sub-keys; cache; isolate big tenants on their own shard |
| Monotonic key hot spot | Range partitioning on an increasing ID or timestamp: all writes hit the last shard | Hash the key, or prefix it with a hash bucket |
| Scatter-gather on a hot path | A frequent query lacks the shard key | Global index or a denormalised copy keyed for that query |
| Uneven growth | Some shards fill faster | Many logical shards; automatic splitting |
| Shard map out of date | Routers cache an old map | Version the map; shards reject or redirect misrouted requests |

## 8. Used in practice

- **Instagram** shards PostgreSQL by user ID into thousands of logical shards on fewer physical servers, and encodes the logical shard in each ID.
- **Vitess** (from YouTube) shards MySQL behind a routing layer and does online resharding; Slack and others use it.
- **DynamoDB** and **Cassandra** partition by hashing the partition key; DynamoDB splits partitions automatically as they grow.
- **Bigtable, HBase and CockroachDB** use range partitioning and split ranges automatically when they grow or get hot.
- **MongoDB** supports both hashed and ranged shard keys, with a balancer moving chunks.

## 9. In the interview

**When to bring it up:** when estimates show the data or write rate is beyond one node, typically more than a few TB or tens of thousands of writes per second.

**30-second version:** "Messages are about 200 TB and 60,000 writes a second, beyond one node. I'll partition by conversation_id hashed, so a conversation's messages live together and the main query, recent messages in a conversation, hits one shard. We create 4,096 logical shards up front and place them on physical nodes, so rebalancing moves whole logical shards. For 'all messages by a user' we keep a second table partitioned by user_id."

**Follow-ups:** What if one conversation is enormous (a channel with a million members)? How do you rebalance without downtime? How do you run a query without the shard key? What about transactions across two users on different shards?

## 10. Practice

<details><summary>Q1. A metrics system range-partitions by timestamp. Writes are slow and one node is at 100% CPU while others are idle. Why, and how do you fix it?</summary>

All new data has the current timestamp, so every write lands in the latest range on one node: a monotonic hot spot. Partition by (metric or host hash, time) instead: a hash prefix spreads concurrent writes across shards, and within each shard data is still ordered by time for range queries on one series.

</details>

<details><summary>Q2. A multi-tenant SaaS app shards by tenant_id. One enterprise tenant is now 40% of all traffic. What do you do?</summary>

Move that tenant to its own dedicated shard (a directory-based mapping makes this easy), possibly a bigger machine or its own cluster. If it outgrows even that, partition within the tenant by a second key (such as user_id or project_id) so its data spans several shards. Rate limits per tenant protect the others meanwhile.

</details>

<details><summary>Q3. Why create 1,024 logical shards when you only have 4 database servers?</summary>

Because moving data later is much easier than rehashing it. Each server holds 256 logical shards; when you add servers, you move whole logical shards (a copy plus a routing change) without changing which logical shard any key belongs to. It also lets you rebalance in small steps and isolate a hot logical shard.

</details>

## 11. Related

- Concepts: [consistent hashing](consistent-hashing.md), [replication](replication.md), [indexing](../02-databases/indexing.md), [distributed transactions](../06-transactions-resilience/distributed-transactions.md), [SQL vs NoSQL](../02-databases/sql-vs-nosql.md)
- Problems: key-value store, chat, news feed, URL shortener, unique ID generator

## References

- Instagram Engineering, "Sharding and IDs at Instagram", 2012. https://instagram-engineering.com/sharding-ids-at-instagram-1cf5a71e5a5c
- Vitess documentation, "Sharding". https://vitess.io/docs/reference/features/sharding/
- Corbett et al., "Spanner: Google's Globally-Distributed Database", OSDI 2012. https://research.google/pubs/spanner-googles-globally-distributed-database-2/
- Amazon DynamoDB developer guide, "Partitions and data distribution". https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.Partitions.html
- Kleppmann, "Designing Data-Intensive Applications", chapter 6. https://dataintensive.net/
