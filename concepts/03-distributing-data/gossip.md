# Gossip protocol

> Module 3: Distributing data · Depth: short explainer · Used in: key-value store, distributed cache, service discovery, user presence, failure detection in large clusters

**In one line:** every node periodically tells a few random other nodes what it knows, so information reaches the whole cluster in about log N rounds without any central server.

## 1. The problem it solves

A cluster of hundreds or thousands of nodes needs to know who is alive, who owns which data and what the latest configuration is. A central registry is a bottleneck and a single point of failure, and having every node heartbeat every other node costs N² messages. Gossip spreads this information with a small, constant amount of work per node per second, keeps working when nodes fail, and scales to very large clusters. It is how Cassandra, Consul and many peer-to-peer systems track membership.

## 2. Intuition

Rumours in an office. Each person, every few minutes, tells two random colleagues the latest news. After one round 3 people know, then about 9, then 27. In an office of 1,000, everyone knows within about 7 rounds, nobody had to send a company-wide email, and it still works if half the office is out sick.

## 3. How it works

1. Every second (or so), each node picks k random peers (the fan-out, often 1 to 3).
2. It sends a digest of its state: for each node it knows, a heartbeat counter or version number.
3. The receiver merges: for each entry, it keeps the higher version. It may reply with the entries it has that are newer (push-pull).
4. A node's own heartbeat counter increases every round. If a node's counter has not increased for a while, peers suspect it is down.

Run the simulation and compare the rounds needed with log₂(N):

<!-- anim: gossip-sim -->

```mermaid
sequenceDiagram
    participant A as Node A
    participant C as Node C
    Note over A: knows B=17, C=40, D=9
    Note over C: knows B=15, C=41, D=12
    A->>C: digest B:17, C:40, D:9
    C-->>A: newer for you: C:41, D:12
    C->>C: take B:17
    A->>A: take C:41, D:12
    Note over A,C: both now hold B=17, C=41, D=12
```

### Failure detection

Simple timeouts misjudge nodes that are merely slow. Production systems use:

- **Phi accrual detection** (Cassandra): instead of yes or no, compute a suspicion level from the history of heartbeat arrival times; act when it crosses a threshold.
- **SWIM** (Consul, Serf, memberlist): ping a random node; if it does not answer, ask a few other nodes to ping it indirectly before declaring it suspect, which avoids false alarms from one bad link. Membership changes then spread by gossip.

## 4. Variants and trade-offs

| Style | How | Notes |
| --- | --- | --- |
| Push | Sender sends its news | Fast early on, slow to reach the last few nodes |
| Pull | Node asks a peer for news | Slow early, fast at the end |
| Push-pull | Both in one exchange | Fastest overall; the usual choice |
| Gossip vs central registry | No single point of failure, scales well | Only eventually consistent; seconds to converge; harder to reason about |

## 5. In the interview

**When to bring it up:** for membership and failure detection in a large peer-to-peer cluster (a Dynamo-style key-value store, a cache cluster without a central coordinator), or for spreading presence or low-priority metadata.

**30-second version:** "Nodes find out about each other through gossip: every second each node exchanges heartbeat versions with a couple of random peers, so a membership change reaches all 500 nodes in about 9 rounds. Failure detection uses phi accrual, so a slow node isn't immediately declared dead. Anything that must be strongly consistent, like the shard map, still goes through a consensus store."

## 6. Practice

<details><summary>Q1. With 1,000 nodes, fan-out 2 and one round per second, roughly how long until everyone knows a new fact?</summary>

Each round roughly triples the number of nodes that know, so it takes about log base 3 of 1,000 ≈ 6 to 7 rounds for most nodes, and a few more for the last stragglers: roughly 8 to 10 seconds. That is why gossip suits membership and metadata, not data that must be up to date immediately.

</details>

<details><summary>Q2. Why not use gossip to decide which node is the leader of a shard?</summary>

Gossip is eventually consistent: for a while different nodes have different views, so two nodes could each believe they are leader. Leader election needs agreement, which needs [consensus](consensus.md) (or a lock in a consensus-backed store). Gossip can spread the result once it is decided.

</details>

## 7. Related

- Concepts: [consensus](consensus.md), [consistent hashing](consistent-hashing.md), [quorums](quorums.md), [Merkle tree](merkle-tree.md)
- Problems: key-value store, distributed cache, service discovery, user presence

## References

- Demers et al., "Epidemic Algorithms for Replicated Database Maintenance", PODC 1987. https://dl.acm.org/doi/10.1145/41840.41841
- Das, Gupta and Motivala, "SWIM: Scalable Weakly-consistent Infection-style Process Group Membership Protocol", DSN 2002. https://www.cs.cornell.edu/projects/Quicksilver/public_pdfs/SWIM.pdf
- Hayashibara et al., "The φ Accrual Failure Detector", SRDS 2004. https://ieeexplore.ieee.org/document/1353004
- HashiCorp, "Gossip protocol" (Serf and Consul). https://developer.hashicorp.com/consul/docs/architecture/gossip
