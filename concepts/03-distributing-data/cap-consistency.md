# CAP theorem and consistency models

> Module 3: Distributing data · Depth: deep dive · Used in: key-value store, payment gateway, ticket booking, chat, news feed, multi-region designs

**In one line:** when the network splits, a replicated system must either refuse some requests (stay consistent) or answer them with possibly stale or conflicting data (stay available); and even without failures, stronger consistency costs latency.

<!-- anim: cap-partition -->

## 1. The problem it solves

Every replicated design quietly picks a point between "every read sees the latest write" and "always answer fast, even if the answer is a bit old". Interviewers want you to make that choice explicitly, per feature, with reasons: a bank balance and the last seat on a flight need strong guarantees; a like count, a feed or a "last seen" status do not. CAP and the consistency models give you the vocabulary to say which, and what it costs.

## 2. Intuition

Two shop branches share one stock list by phone. The phone line goes dead. A customer asks the first branch for the last item. The manager can say "sorry, I can't check with the other branch, come back later" (consistent but unavailable), or sell it and sort it out later if the other branch sold it too (available but possibly wrong). There is no third option while the line is down. When the line works, phoning before every sale is safe but slow; selling first and syncing every few minutes is fast but sometimes oversells. That second trade-off is the one you live with every day.

## 3. How it works

### CAP, stated carefully

- **C, consistency** (here meaning linearizability): every read returns the most recent completed write, as if there were one copy.
- **A, availability:** every request to a non-failed node gets a non-error response.
- **P, partition tolerance:** the system keeps working when messages between nodes are lost.

Networks do partition, so P is not optional. CAP therefore says: **during a partition, choose C or A** for each operation. Step through both choices in the animation at the top.

Common misreadings to avoid: CAP is not "pick any two of three", and it says nothing about normal operation. Most systems are not purely CP or AP; they let you choose per request (Cassandra and DynamoDB consistency levels) or behave differently per feature.

### PACELC: the trade-off you face every day

PACELC extends CAP: **if Partition, choose Availability or Consistency; Else, choose Latency or Consistency.** Even with no failure, keeping replicas in sync means waiting for them (cross-zone or cross-region round trips), so stronger consistency costs latency all the time.

| System (default settings) | During a partition | Normally |
| --- | --- | --- |
| DynamoDB, Cassandra (eventual reads) | Available | Low latency |
| Spanner, CockroachDB | Consistent | Consistency (pays latency) |
| MongoDB (majority writes, primary reads) | Consistent | Consistency |
| A single-leader SQL database with async replicas | The leader side stays consistent; replicas serve stale reads | Latency on replica reads |

### The consistency models, strongest to weakest

```mermaid
flowchart TB
    L[Linearizable:<br/>one copy, real-time order]:::bad --> SEQ[Sequential:<br/>one global order, not real-time]:::db
    SEQ --> CAU[Causal:<br/>cause before effect for everyone]:::db
    CAU --> SESS[Session guarantees:<br/>read-your-writes, monotonic reads]:::cache
    SESS --> EV[Eventual:<br/>replicas converge if writes stop]:::cache
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

| Model | Guarantee | Cost | Use for |
| --- | --- | --- | --- |
| Linearizable | Reads see the latest write; operations appear instant and in real-time order | Coordination on every operation; unavailable in a minority partition | Locks, leader election, unique usernames, balances, inventory decrements |
| Sequential | All nodes see operations in the same order, not necessarily real-time | Still a global order | Rarely chosen directly |
| Causal | If A caused B (a reply to a post), everyone sees A before B; unrelated writes may differ in order | Track dependencies (version vectors) | Comments, chat, collaborative apps |
| Read-your-writes, monotonic reads | A user sees their own writes and never goes back in time | Session routing or version tracking | Profiles, settings, anything a user edits and views |
| Eventual | If writes stop, all replicas end up the same | Cheapest, always available | Like counts, view counts, feeds, presence, DNS |

### Strong vs eventual, in one example

A user changes their display name from "Ana" to "Ann".

- **Linearizable:** once the change is confirmed, every reader everywhere sees "Ann".
- **Read-your-writes:** the user sees "Ann" right away; a friend on another continent may see "Ana" for a second.
- **Eventual:** anyone, including the user, may see "Ana" briefly; all replicas show "Ann" soon after.

## 4. Architecture: mixing consistency levels in one product

```mermaid
flowchart TB
    U[User actions]:::client --> P[Pay, book a seat,<br/>claim a username]:::svc
    U --> F[Post, comment,<br/>edit profile]:::svc
    U --> V[Like, view count,<br/>presence, feed]:::svc
    P -->|linearizable:<br/>leader or consensus store,<br/>conditional writes| S1[(Strong store)]:::db
    F -->|read-your-writes:<br/>session routing| S2[(Replicated DB)]:::db
    V -->|eventual:<br/>async, cached, counters merged| S3[(AP store + cache)]:::cache
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

Choosing per feature is the senior move: you pay for strong consistency only where being wrong is expensive.

## 5. Workflow: deciding the level for a feature

1. Ask what goes wrong if a reader sees a value that is a few seconds old, or if two writes conflict.
2. If the answer is money, safety, or a promise you cannot break (double booking, oversold stock, duplicate username): linearizable for that operation. Use a single leader, a consensus store, or conditional writes.
3. If only the writer would be confused: read-your-writes.
4. If nobody is harmed by brief staleness: eventual, and make it cheap with caches and async replication.
5. State the failure behaviour: during a partition, the strong operations return errors on the minority side, and the eventual ones keep working and merge later.
6. Failure path: for eventual data, choose how conflicts are merged ([quorums and conflict resolution](quorums.md)): last-writer-wins, CRDT counters, or application logic.

## 6. Variants and trade-offs

| Approach | Availability in a partition | Latency | Complexity |
| --- | --- | --- | --- |
| Single leader, reads from leader | Minority side unavailable for writes and fresh reads | One hop to the leader (maybe cross-region) | Low |
| Single leader, reads from replicas | Reads stay up (stale) | Low for reads | Low, but stale reads to handle |
| Consensus (Raft, Paxos) | Majority side available | One majority round trip per write | Medium (use etcd, ZooKeeper, Spanner) |
| Leaderless quorums | Tunable per request | Tunable | Medium; conflicts possible |
| Multi-leader or AP with CRDTs | Fully available | Lowest, local writes | High: conflict resolution |

## 7. Numbers to remember

| Item | Rough value |
| --- | --- |
| Majority write within one region (3 zones) | About 1 to 2 ms extra |
| Majority write across continents | 100 ms or more extra |
| Typical eventual-consistency window, healthy | Milliseconds to a second or two |
| Spanner commit wait (TrueTime uncertainty) | Single-digit milliseconds |

## 8. Failure modes

- **Assuming strong consistency from an eventually consistent store:** reading right after writing to DynamoDB with eventual reads, or to a lagging replica, returns old data. Use strongly consistent reads where it matters.
- **Strong consistency everywhere:** a global app that synchronously replicates every like across continents is slow and goes down in partitions for no benefit.
- **Ignoring the partition case:** the design says "replicated" but never says what users see when regions cannot talk.
- **Last-writer-wins with skewed clocks:** a node with a fast clock silently wins every conflict, and real writes are lost.

## 9. Used in practice

- **DynamoDB** defaults to eventually consistent reads and offers strongly consistent reads (at double the read cost) within a region; global tables replicate across regions asynchronously with last-writer-wins.
- **Cassandra** lets every query choose ONE, QUORUM, LOCAL_QUORUM, ALL and so on.
- **Google Spanner** provides external consistency (linearizability) globally using TrueTime clocks and Paxos, paying with commit latency.
- **ZooKeeper and etcd** are CP stores used for locks, leader election and configuration.
- **DNS** is the classic eventually consistent system: record changes spread as caches expire.

## 10. In the interview

**When to bring it up:** in the non-functional requirements ("is slightly stale data acceptable?") and again whenever you add replicas or regions.

**30-second version:** "Different data needs different guarantees. Seat holds must be linearizable, so they go through a single leader with a conditional write, and during a partition the minority region can't book seats. The seat map users browse is eventually consistent from a cache; a few seconds of staleness just means a seat may turn out taken at checkout. Profiles use read-your-writes via session routing."

**Follow-ups:** Is your system CP or AP? (Answer per operation.) What does a user see during a partition? How do you merge conflicting writes? What does PACELC add?

## 11. Practice

<details><summary>Q1. Classify each feature as needing linearizable, read-your-writes or eventual consistency: (a) unique username sign-up, (b) a user's own bio edit, (c) a video's view counter, (d) withdrawing money.</summary>

(a) Linearizable: two people must not get the same username; use a unique constraint or a conditional put. (b) Read-your-writes: the user must see their edit; others can lag. (c) Eventual: approximate and delayed is fine; aggregate counts asynchronously. (d) Linearizable: the balance check and debit must be atomic.

</details>

<details><summary>Q2. A team says "we use Cassandra, so we're AP, so we can't have consistent reads." Correct them.</summary>

Cassandra lets each operation choose its consistency level. With replication factor 3, writing and reading at QUORUM gives R + W > N, so reads see the latest acknowledged write (barring edge cases such as concurrent writes resolved by timestamps). The cost is that those operations fail when a majority of replicas is unreachable. AP or CP describes a configuration per operation, not the product.

</details>

<details><summary>Q3. Why does PACELC matter more than CAP in day-to-day design?</summary>

Partitions are rare; the latency cost of consistency is paid on every request. A design that synchronously replicates across regions adds about 100 ms or more to every write even when the network is fine. PACELC makes you decide whether that latency is worth it for each operation.

</details>

## 12. Related

- Concepts: [replication](replication.md), [quorums and conflict resolution](quorums.md), [consensus](consensus.md), [isolation and MVCC](../02-databases/isolation-mvcc.md), [multi-region](../08-specialised/multi-region.md)
- Problems: key-value store, ticket booking, payment gateway, chat, news feed

## References

- Gilbert and Lynch, "Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services", 2002. https://dl.acm.org/doi/10.1145/564585.564601
- Eric Brewer, "CAP Twelve Years Later: How the 'Rules' Have Changed", IEEE Computer, 2012. https://www.infoq.com/articles/cap-twelve-years-later-how-the-rules-have-changed/
- Daniel Abadi, "Consistency Tradeoffs in Modern Distributed Database System Design" (PACELC), IEEE Computer, 2012. https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf
- Jepsen, "Consistency Models" (an illustrated map). https://jepsen.io/consistency
- Werner Vogels, "Eventually Consistent", ACM Queue, 2008. https://queue.acm.org/detail.cfm?id=1466448
