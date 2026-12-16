# Consensus and coordination

> Module 3: Distributing data · Depth: deep dive · Used in: consensus service (Raft), distributed lock manager, job scheduler, service discovery, key-value store, Kafka, Kubernetes control plane

**In one line:** consensus lets a group of machines agree on one ordered log of decisions even when some crash or the network splits, as long as a majority can talk; you use it (through etcd, ZooKeeper or a database built on Raft) for leader election, locks, configuration and strongly consistent metadata.

<!-- anim: raft -->

## 1. The problem it solves

Some decisions in a distributed system must be made exactly once and seen the same way by everyone: who is the leader of this shard, who holds this lock, what the current cluster configuration is, whether this transaction committed. Getting this wrong gives you split brain, double-processed jobs and corrupted data. Doing it with simple heartbeats and timeouts fails under partitions and pauses. Consensus algorithms such as Raft and Paxos solve it with proofs behind them. You rarely implement them, but senior interviews expect you to know when to reach for them, what they guarantee, and what they cost.

## 2. Intuition

A committee of five makes decisions by majority vote, and keeps one numbered minute book. A chair proposes each decision; it is final once three members have written it in their copies. If the chair disappears, members wait a random while, and the first to call an election and win three votes becomes the new chair for a new numbered session. Because any two groups of three share at least one member, two chairs can never both get a decision passed in the same session, and no decision that passed is ever forgotten.

## 3. How it works

### What consensus guarantees

- **Agreement:** all nodes that decide, decide the same value (for each slot in the log).
- **Validity:** the decided value was actually proposed by someone.
- **Termination:** as long as a majority is up and can communicate (for long enough), decisions keep being made.

Applied to a log of commands, this gives **state machine replication**: every node applies the same commands in the same order, so they all reach the same state. That is how etcd, ZooKeeper, Consul and the metadata layers of Kafka (KRaft), CockroachDB and Spanner work.

### Raft in three parts

Step through each in the animation at the top.

1. **Leader election.** Nodes are followers, candidates or the leader. Time is divided into numbered **terms**. A follower that hears no heartbeat before its randomised timeout becomes a candidate, starts a new term, votes for itself and asks the others. A node votes at most once per term, and only for a candidate whose log is at least as up to date as its own. A majority of votes makes a leader. Random timeouts make split votes rare.
2. **Log replication.** Clients send commands to the leader. The leader appends each to its log and sends it to followers (AppendEntries, which doubles as the heartbeat). Once a majority has stored an entry, it is **committed**: the leader applies it, replies to the client and tells followers to apply it.
3. **Safety.** A leader never overwrites its log; followers with conflicting uncommitted entries are brought in line with the leader. The voting rule guarantees that any new leader already has every committed entry. A node from an old term that comes back steps down as soon as it sees a higher term.

```mermaid
stateDiagram-v2
    [*] --> Follower
    Follower --> Candidate: election timeout
    Candidate --> Candidate: split vote, new term
    Candidate --> Leader: majority of votes
    Candidate --> Follower: sees current leader or higher term
    Leader --> Follower: sees higher term
```

### Majorities and fault tolerance

| Cluster size | Majority | Failures tolerated |
| --- | --- | --- |
| 3 | 2 | 1 |
| 5 | 3 | 2 |
| 7 | 4 | 3 |
| 4 | 3 | 1 (no better than 3, and slower) |

Use odd sizes. More nodes tolerate more failures but every write waits for more of them, so 3 or 5 is normal.

### Coordination services and what they are used for

You almost never run Raft yourself. You use a coordination service built on it:

| Need | How it is done with etcd or ZooKeeper |
| --- | --- |
| Leader election for your service | Each instance tries to create a key with a lease (etcd) or an ephemeral sequential node (ZooKeeper); the winner is leader while its lease lives |
| Distributed lock | The same idea: hold a key with a lease; others watch it and wait |
| Service discovery and membership | Instances register keys with leases; clients watch the directory |
| Configuration | Store config keys; services watch for changes |
| Shard maps | Store which node owns which shard, updated atomically |

### Leases and fencing tokens

A lock holder can pause (garbage collection, a slow disk, a VM migration) past its lease expiry, while another node takes the lock. When the first wakes up, it still believes it holds the lock. The fix is a **fencing token**: each lock grant comes with an increasing number (etcd's revision, ZooKeeper's zxid), and the storage being protected rejects any write with a token lower than one it has already seen.

```mermaid
sequenceDiagram
    participant A as Worker A
    participant L as Lock service (etcd)
    participant B as Worker B
    participant S as Storage
    A->>L: acquire lock
    L-->>A: granted, token 33
    Note over A: long GC pause, lease expires
    B->>L: acquire lock
    L-->>B: granted, token 34
    B->>S: write (token 34)
    S-->>B: ok, highest token seen = 34
    A->>S: write (token 33), after waking up
    S-->>A: rejected: token 33 < 34
```

### Raft vs Paxos and others

| Protocol | Notes |
| --- | --- |
| Paxos (and Multi-Paxos) | The original family (Lamport); proven but famously hard to implement fully; used in Chubby and Spanner |
| Raft | Designed to be understandable; strong leader; used by etcd, Consul, CockroachDB, TiKV, MongoDB-like elections, Kafka KRaft |
| ZAB | ZooKeeper's protocol; similar in spirit to Raft |
| Byzantine (PBFT, HotStuff) | Tolerate lying or malicious nodes; needed in blockchains, not in a company's own data centre |

## 4. Architecture: where consensus sits

```mermaid
flowchart TB
    subgraph Data[Data plane: high volume]
      direction TB
      S1[(Shard 1 leader<br/>+ replicas)]:::db
      S2[(Shard 2 leader<br/>+ replicas)]:::db
      W[Workers and services]:::svc
    end
    subgraph Control[Control plane: small, strongly consistent]
      direction TB
      E1[etcd 1]:::queue
      E2[etcd 2]:::queue
      E3[etcd 3]:::queue
      E1 <--> E2 <--> E3
    end
    W -.->|leases, locks,<br/>leader election| Control
    S1 & S2 -.->|which node leads,<br/>shard map| Control
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

Keep consensus on the **control plane**: small amounts of critical metadata, changed rarely. Bulk data flows through the data plane, which uses the control plane only to know who leads and who owns what. (Some databases, such as CockroachDB and Spanner, run a consensus group per data range, accepting the cost for strong consistency.)

## 5. Workflow: a job scheduler that must run each job exactly once

1. Three scheduler instances start. Each tries to create the key `/scheduler/leader` in etcd with a 10-second lease.
2. One succeeds and becomes leader; the others watch the key.
3. The leader keeps its lease alive every few seconds and dispatches due jobs, passing its lease revision as a fencing token to the job store.
4. Failure path: the leader's VM freezes. Its lease expires after 10 seconds, the key is deleted, a watcher wins the new election and resumes dispatching. If the old leader wakes and tries to mark a job dispatched, the job store rejects its older token.

## 6. Variants and trade-offs

| Choice | Option A | Option B |
| --- | --- | --- |
| Use a coordination service vs build in | etcd or ZooKeeper: proven, separate system to run | Embedded Raft library: fewer moving parts, more expertise needed |
| Consensus per range vs one control plane | Strong consistency for all data, higher write latency (Spanner, CockroachDB) | Fast data path, consensus only for metadata |
| Lease length | Short: fast failover, more false expiries | Long: fewer false expiries, slower failover |
| Cluster size | 3: fastest, survives 1 failure | 5: survives 2, slightly slower writes |

## 7. Numbers to remember

| Item | Rough value |
| --- | --- |
| Raft election timeout (etcd default) | About 1 s; heartbeat about 100 ms |
| Write latency within one region | A few ms (one majority round trip plus fsync) |
| etcd write throughput | Thousands to tens of thousands of small writes per second; not a general database |
| Recommended etcd data size | A few GB at most (default limit 2 GB, configurable to 8 GB) |
| Typical cluster | 3 or 5 nodes, spread across zones |

## 8. Failure modes

| Failure | What happens | Mitigation |
| --- | --- | --- |
| Loss of majority | No writes, no new leader; the system is unavailable (by design) | Spread nodes across zones; monitor quorum health |
| Using etcd or ZooKeeper as a database | Large values and high write rates make it slow and unstable | Store only small metadata |
| Lock without fencing | Two workers act at once after a pause | Fencing tokens checked by the resource |
| Slow disks | fsync latency delays every commit and can trigger elections | Fast, dedicated disks for the log |
| Cross-region consensus by accident | Every write pays an intercontinental round trip | Keep each consensus group within a region unless global strong consistency is a requirement |

## 9. Used in practice

- **Kubernetes** stores all cluster state in etcd.
- **Kafka** replaced ZooKeeper with KRaft, a Raft-based controller quorum, for cluster metadata.
- **Google Chubby** (Paxos) provides locks and small files for Bigtable and GFS master election.
- **CockroachDB and TiKV** run a Raft group per data range.
- **Spanner** uses Paxos groups per split, plus TrueTime for global ordering.
- **HashiCorp Consul** uses Raft for its catalog and key-value store.

## 10. In the interview

**When to bring it up:** whenever something must have exactly one owner or one agreed value: a leader, a lock, a shard map, a job that must run once, a configuration change.

**30-second version:** "Each scheduler shard needs exactly one active leader, so instances elect one through an etcd lease. etcd runs Raft on three nodes across three zones, so it survives a zone loss. The leader passes its lease revision as a fencing token with every write to the job table, so a leader that was paused and lost its lease can't double-dispatch jobs."

**Follow-ups:** Why an odd number of nodes? What happens if two of three etcd nodes fail? Why do you need fencing tokens with leases? Why not run consensus across regions?

## 11. Practice

<details><summary>Q1. Your service uses a Redis key with a TTL as a lock to ensure one worker processes each batch. Sometimes two workers process the same batch. Explain and fix.</summary>

A worker can pause or run slowly past the TTL; the key expires, a second worker takes the lock, and the first carries on, believing it still holds it. (A single Redis node can also lose the key on failover.) Fix: get a lock with an increasing fencing token (etcd revision or ZooKeeper zxid), and have the batch store reject writes with an older token. Also make batch processing idempotent so a rare double run is harmless.

</details>

<details><summary>Q2. A 5-node Raft cluster is split 2 and 3. What happens on each side, and what happens when it heals?</summary>

The side with 3 nodes has a majority: it keeps or elects a leader and continues committing writes. The side with 2 cannot commit anything; if the old leader is there, its writes never reach a majority and time out. When the partition heals, the minority nodes see the higher term, step down if needed, and replace any uncommitted entries with the majority leader's log. No committed write is lost.

</details>

<details><summary>Q3. Why not store user sessions in etcd, since it is strongly consistent?</summary>

etcd is built for small, rarely changing, critical metadata. Sessions are high-volume, frequently written data: every write goes through Raft and fsync on a majority, throughput is limited, and the total data size is capped at a few GB. Use Redis or a database for sessions and keep etcd for coordination.

</details>

## 12. Related

- Concepts: [replication](replication.md), [CAP and consistency](cap-consistency.md), [quorums](quorums.md), [gossip](gossip.md), [idempotency](../05-async-events/idempotency.md)
- Problems: consensus service (Raft), job scheduler, distributed lock manager, service discovery, key-value store

## References

- Ongaro and Ousterhout, "In Search of an Understandable Consensus Algorithm (Raft)", USENIX ATC 2014. https://raft.github.io/raft.pdf
- The Raft site, with an interactive visualisation. https://raft.github.io/
- Lamport, "Paxos Made Simple", 2001. https://lamport.azurewebsites.net/pubs/paxos-simple.pdf
- Burrows, "The Chubby Lock Service for Loosely-Coupled Distributed Systems", OSDI 2006. https://research.google/pubs/the-chubby-lock-service-for-loosely-coupled-distributed-systems/
- Martin Kleppmann, "How to do distributed locking", 2016 (fencing tokens). https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- etcd documentation, "Tuning" and "System limits". https://etcd.io/docs/
