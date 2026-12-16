# Replication, failover and leader election

> Module 3: Distributing data · Depth: deep dive · Used in: every stateful system; especially key-value store, relational database, payment gateway, chat, multi-region designs

**In one line:** keep copies of the data on several machines so you survive failures and spread reads; the hard parts are how stale the copies may be, and how to pick a new leader without losing writes or ending up with two.

<!-- anim: replication-flow -->

## 1. The problem it solves

Machines, disks and whole data centres fail. If your data lives on one machine, a failure means downtime at best and data loss at worst. Copies on other machines (replicas) fix that, and also let you serve reads from many machines and from places closer to users. But copies raise new questions every interviewer asks: Is a write confirmed before or after it reaches the replicas? Can a user read a stale copy? When the primary dies, who takes over, how fast, and what happens to writes it had not yet shipped?

## 2. Intuition

A head chef (the leader) writes every change to tonight's menu in a book. Assistants (followers) copy each change into their own books as they hear it. Waiters can read any book, but an assistant who was busy may be a few changes behind. If the head chef faints, the kitchen must agree on which assistant takes over, ideally the one with the most complete book, and make sure that when the head chef wakes up they do not keep shouting orders.

## 3. How it works

### Three replication topologies

| Topology | Writes go to | Good for | Main problem |
| --- | --- | --- | --- |
| Single leader (primary-replica) | One leader; followers copy its log | Most databases (Postgres, MySQL, MongoDB, Kafka partitions) | The leader is a bottleneck and a failover point |
| Multi-leader | Several leaders (often one per region), syncing with each other | Multi-region writes, offline clients, collaborative editing | Write conflicts must be resolved |
| Leaderless | Any replica; clients write to several and read from several ([quorums](quorums.md)) | High availability (Dynamo, Cassandra, Riak) | Stale reads unless quorums are tuned; conflict handling |

### How a single-leader system replicates

1. The leader writes each change to its log (the write-ahead log, binlog or oplog).
2. Followers pull or receive the log and apply it in the same order.
3. Each follower tracks its position in the log; **replication lag** is how far behind it is.

**Synchronous vs asynchronous:**

| Mode | Leader confirms the write when | Durability on leader loss | Latency and availability |
| --- | --- | --- | --- |
| Asynchronous | It has written locally | Recent writes can be lost | Fastest; followers never block writes |
| Semi-synchronous | At least one follower has it | Confirmed writes survive one failure | One extra in-region round trip; if no follower answers, writes stall or fall back to async |
| Synchronous (all) | Every follower has it | Strong | Slowest; any slow follower blocks all writes |
| Quorum or consensus | A majority has it | Strong; automatic, safe failover | Needs 3 or 5 nodes; one majority round trip |

Step through async replication, semi-sync and a leader failure in the animation at the top.

### Reading from replicas: consistency problems and fixes

| Problem | Example | Fix |
| --- | --- | --- |
| Read-your-own-writes | A user edits their profile, refreshes, sees the old one | Read from the leader for a few seconds after the user writes, or read from a replica only once it has reached the user's last write position |
| Monotonic reads | A user sees a comment, refreshes, it disappears (second replica is further behind) | Pin each user to one replica |
| Consistent prefix | A reply appears before the question it answers | Keep causally related writes in the same partition or order |

### Failover

```mermaid
stateDiagram-v2
    [*] --> Healthy
    Healthy --> Suspect: missed heartbeats
    Suspect --> Healthy: heartbeat returns
    Suspect --> Electing: timeout (for example 10 to 30 s)
    Electing --> Promoting: most up-to-date follower chosen
    Promoting --> Fencing: new epoch, old leader fenced off
    Fencing --> Redirecting: clients and replicas pointed to new leader
    Redirecting --> Healthy
```

1. **Detect:** the leader misses heartbeats. Too short a timeout causes needless failovers on brief hiccups; too long means minutes of downtime.
2. **Choose:** pick the follower with the most of the log. Safely deciding this needs agreement between nodes, which is a [consensus](consensus.md) problem; tools like Patroni (Postgres), Orchestrator (MySQL) or the database's own Raft do this.
3. **Fence the old leader:** give the new leader a higher **epoch** (term) number and make storage and clients reject anything from a lower epoch, or cut the old leader off (STONITH: "shoot the other node in the head"). Otherwise you get **split brain**: two leaders accepting conflicting writes.
4. **Redirect:** update DNS, a virtual IP, a proxy or service discovery so clients find the new leader.
5. **Handle the gap:** with async replication, writes the old leader confirmed but did not ship are lost or must be reconciled when it returns.

## 4. Architecture: a replicated database in one region

```mermaid
flowchart TB
    APP[Services]:::svc --> PX[Proxy or driver:<br/>writes to leader,<br/>reads to replicas]:::edge
    PX -->|writes| L[(Leader<br/>zone a)]:::db
    PX -->|reads| F1[(Replica<br/>zone b)]:::db
    PX -->|reads| F2[(Replica<br/>zone c)]:::db
    L -->|WAL stream, semi-sync| F1
    L -->|WAL stream, async| F2
    HA[Failover manager:<br/>Patroni with etcd]:::queue -.->|health, leader lock| L & F1 & F2
    F2 -->|async, cross-region| DR[(DR replica<br/>other region)]:::db
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

Replicas sit in different availability zones so a zone outage leaves a copy. A replica in another region (async, because cross-region latency is high) protects against losing a whole region.

## 5. Workflow: a write, then a read, at semi-sync

1. The client sends `UPDATE` to the leader through the proxy.
2. The leader writes it to its WAL and ships it to both replicas.
3. The replica in zone b acknowledges; the leader commits and confirms to the client (one extra in-region round trip, about 1 ms).
4. The client reads its own data; the proxy routes it to the leader for the next few seconds (read-your-writes).
5. Other users' reads go to replicas, which are milliseconds behind.
6. Failure path: the leader's zone fails. The failover manager sees the leader lock expire in etcd, promotes the zone-b replica (which has every confirmed write, thanks to semi-sync), bumps the epoch, and the proxy starts sending writes there, typically within 10 to 30 seconds.

## 6. Variants and trade-offs

| Choice | Option A | Option B |
| --- | --- | --- |
| Async vs semi-sync | Lowest latency; may lose the last seconds of writes on failover | Confirmed writes survive one failure; a bit slower |
| Reads from replicas | Scales reads; stale reads possible | Reads from leader: always fresh; leader carries all load |
| Automatic vs manual failover | Fast recovery; risk of false failovers and split brain if done badly | Safe, human judgement; minutes to hours of downtime |
| Single vs multi-leader across regions | Simple, but writes cross the globe | Local writes everywhere, but conflicts to resolve |
| Physical (WAL) vs logical replication | Byte-exact copies, same version | Row changes; can replicate across versions and into other systems |

## 7. Numbers to remember

| Item | Rough value |
| --- | --- |
| Replication lag in one region, healthy | Milliseconds to under a second |
| Cross-region lag | Round trip (60 to 200 ms) plus apply time; seconds under load |
| Failover time, automatic | 10 to 60 seconds typical; managed services often quote under a minute or two |
| Typical replica count | 1 leader plus 2 replicas across 3 zones |
| RPO with async replication | The lag at the moment of failure (seconds) |

## 8. Failure modes

| Failure | What happens | Mitigation |
| --- | --- | --- |
| Split brain | Two leaders accept writes; data diverges | Consensus-based election, epochs, fencing tokens |
| Lost writes on failover | Async writes never reached followers | Semi-sync or quorum commit for important data |
| False failover | A GC pause or network blip triggers an unnecessary election | Sensible timeouts; require several missed heartbeats |
| Replica lag spike | Heavy writes or a long query on a replica | Monitor lag; take lagging replicas out of the read pool |
| Cascading failure | The new leader cannot take the full load | Keep headroom; same instance size for replicas |
| Stale reads confuse users | Read-your-writes not handled | Route recent writers to the leader |

## 9. Used in practice

- **PostgreSQL** streams its WAL to replicas (sync or async per replica); Patroni with etcd is a popular failover manager.
- **MySQL** replicates its binlog; semi-sync plugins and Group Replication add stronger guarantees; GitHub used Orchestrator for failover.
- **Amazon Aurora** writes to six storage copies across three zones and commits on four of six, separating storage replication from compute.
- **Kafka** replicates each partition from a leader to followers; only in-sync replicas can become leader.
- **MongoDB replica sets** elect a primary with a Raft-like protocol.
- **GitHub's 2018 outage** followed a 43-second network partition that triggered a cross-region failover, leaving writes on both sides that took about a day to reconcile: a real lesson in failover risk.

## 10. In the interview

**When to bring it up:** for every stateful component: say how many copies, where, sync or async, and what happens on failure.

**30-second version:** "Each shard has a leader and two replicas in three availability zones. Writes commit when one replica has them (semi-sync), so a zone failure loses no confirmed writes. Reads that can be slightly stale go to replicas; a user's own reads go to the leader for a few seconds after they write. Failover is automatic via Patroni and etcd, with epoch numbers to fence the old leader."

**Follow-ups:** What happens to writes in flight during failover? How do you avoid split brain? How do you guarantee read-your-writes? Why not synchronous replication to every replica?

## 11. Practice

<details><summary>Q1. A bank uses async replication. The primary fails and a replica 3 seconds behind is promoted. What is lost, and what would you change?</summary>

Up to 3 seconds of confirmed transactions, which the customers believe succeeded. For money that is not acceptable. Use semi-sync or quorum commit (a write is confirmed only when a second copy has it), and accept the extra millisecond of latency. Keep async only for the cross-region disaster-recovery replica, and treat a region failover as a declared incident with reconciliation.

</details>

<details><summary>Q2. After posting a comment, users sometimes see it disappear on refresh. Explain and fix.</summary>

The write went to the leader, but the refresh was served by a lagging replica (read-your-writes violation), or by a different replica that was further behind than the first (monotonic reads violation). Route each user's reads to the leader for a short window after they write (or until replicas reach their write position), and pin a user's reads to one replica.

</details>

<details><summary>Q3. Why does safe automatic failover need a majority of nodes or an external coordinator?</summary>

During a network partition, each side may think the other is dead. If both promote a leader, you get split brain. Requiring a majority (or a lock in a consensus-backed store like etcd) means only one side can elect a leader, because two majorities cannot exist at once. Fencing with epoch numbers then makes sure the old leader's writes are rejected even if it is still running.

</details>

## 12. Related

- Concepts: [quorums](quorums.md), [consensus](consensus.md), [CAP and consistency](cap-consistency.md), [sharding](sharding.md), [write-ahead log](../07-storage/wal.md), [multi-region](../08-specialised/multi-region.md)
- Problems: key-value store, relational database, payment gateway, chat

## References

- PostgreSQL documentation, "High Availability, Load Balancing, and Replication". https://www.postgresql.org/docs/current/high-availability.html
- Verbitski et al., "Amazon Aurora: Design Considerations for High Throughput Cloud-Native Relational Databases", SIGMOD 2017. https://www.amazon.science/publications/amazon-aurora-design-considerations-for-high-throughput-cloud-native-relational-databases
- GitHub Blog, "October 21 post-incident analysis", 2018. https://github.blog/news-insights/company-news/oct21-post-incident-analysis/
- Kleppmann, "Designing Data-Intensive Applications", chapter 5. https://dataintensive.net/
