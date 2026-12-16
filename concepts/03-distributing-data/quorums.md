# Quorums and conflict resolution

> Module 3: Distributing data · Depth: standard · Used in: key-value store, distributed cache, shopping cart, chat, collaborative docs, multi-region designs

**In one line:** with N copies, write to W of them and read from R of them; if R + W > N every read overlaps the latest write, and when concurrent writes do conflict you need a rule (last-writer-wins, version vectors, CRDTs) to merge them.

## 1. The problem it solves

In a leaderless or multi-leader system there is no single node that decides the order of writes. Copies can miss writes while they are down or partitioned, and two clients can update the same key at the same time on different replicas. You need a way to make reads return fresh data despite some replicas being behind, and a way to decide what the value is when replicas disagree. This is the core of Dynamo-style stores (Cassandra, Riak, DynamoDB's roots) and of offline-first and collaborative apps.

## 2. Intuition

Five friends each keep a copy of the group's shared shopping list. To add an item, you must tell at least three of them. To read the list, you ask at least three. Since any three you ask and any three you told must have at least one person in common, you always hear about the latest item. If two people change the same line at the same moment, though, you need a house rule to settle it: the later timestamp wins, or keep both and ask.

## 3. How it works

### N, W and R

- **N:** the number of replicas for each key (often 3).
- **W:** how many replicas must confirm a write before it counts as done.
- **R:** how many replicas a read waits for; the client (or coordinator) takes the newest version among them.

If **R + W > N**, the set of replicas read and the set written always share at least one node, so the read sees the latest acknowledged write. Try it, including taking replicas down:

<!-- anim: quorum-lab -->

| Setting (N = 3) | Effect |
| --- | --- |
| W = 2, R = 2 | Balanced; tolerates 1 replica down for both reads and writes. The common default (QUORUM). |
| W = 3, R = 1 | Fast reads; any one replica down blocks writes |
| W = 1, R = 3 | Fast writes; any one replica down blocks reads |
| W = 1, R = 1 | Fastest and most available; stale reads likely (eventual consistency) |

Quorums are not a full guarantee of linearizability on their own: concurrent writes, a write that fails after reaching some replicas, and "sloppy" quorums can still produce surprising reads. Systems that need strict guarantees use [consensus](consensus.md) instead.

### Keeping replicas converged

- **Read repair:** when a read sees an older version on some replica, the coordinator writes the newest version back to it.
- **Hinted handoff:** if a target replica is down, another node holds the write with a "hint" and delivers it when the replica returns. (With a sloppy quorum, those stand-in nodes count towards W, which keeps writes available but weakens the R + W > N overlap.)
- **Anti-entropy:** background processes compare replicas using [Merkle trees](merkle-tree.md) and copy over missing data.

### When writes conflict

```mermaid
sequenceDiagram
    participant A as Client A
    participant R1 as Replica 1
    participant R2 as Replica 2
    participant B as Client B
    Note over R1,R2: cart = [milk]   (version vector {r1:1})
    A->>R1: add eggs
    Note over R1: cart = [milk, eggs] {r1:2}
    B->>R2: add bread (during a partition)
    Note over R2: cart = [milk, bread] {r1:1, r2:1}
    R1-->>R2: sync after the partition heals
    Note over R1,R2: neither version vector is newer: concurrent, a real conflict
    alt last-writer-wins
        Note over R1,R2: keep the later timestamp: eggs or bread is silently lost
    else keep siblings and merge
        Note over R1,R2: union: [milk, eggs, bread] {r1:2, r2:1}
    end
```

| Strategy | How | Pros | Cons |
| --- | --- | --- | --- |
| Last-writer-wins (LWW) | Highest timestamp wins | Simple; Cassandra's default | Silently drops concurrent writes; clock skew picks the wrong winner |
| Version vectors and siblings | Each replica counts its updates; if neither vector dominates, keep both versions for the app to merge | Never loses a write; detects true concurrency | The application must merge; vectors grow |
| CRDTs | Data types whose merges always converge: counters, sets, maps, text sequences | Automatic, correct merging without coordination | Only for data that fits a CRDT; metadata overhead |
| Application rules | Domain logic: "a cancelled order beats a shipped one", "sum the quantities" | Matches business meaning | Must be written and tested per case |
| Avoid conflicts | Route all writes for a key to one leader or home region | No merging at all | Less available; higher latency for remote users |

### Common CRDTs

- **G-Counter / PN-Counter:** each replica counts its own increments (and decrements); the value is the sum. Good for likes and views.
- **OR-Set (observed-remove set):** adds and removes are tagged so a remove only removes what it saw. Good for carts and tags.
- **LWW-Register:** a single value with timestamp ordering (explicitly accepting LWW).
- **Sequence CRDTs (RGA, Yjs, Automerge):** for collaborative text editing.

## 4. Variants and trade-offs

| Choice | Option A | Option B |
| --- | --- | --- |
| Quorum vs consensus | Quorum: no leader, available, tunable; edge cases on concurrency | Consensus: strict order and linearizability; leader and majority needed |
| Strict vs sloppy quorum | Strict: only the key's home replicas count; may be unavailable | Sloppy: any healthy node counts; available but weaker |
| LWW vs merge | Simple, lossy | Correct, more work |
| Local vs global quorum (multi-region) | LOCAL_QUORUM: fast, consistent within a region | Global QUORUM: consistent across regions, slow |

## 5. Numbers to remember

- N = 3 with W = R = 2 is the usual default. Use N = 5 to survive two failures.
- Read latency with R replicas is set by the slowest of the R fastest replies, so higher R raises tail latency.
- LOCAL_QUORUM in Cassandra keeps both reads and writes inside one region's replicas (a few ms), while global QUORUM crosses regions (100 ms or more).

## 6. Failure modes

- **R + W ≤ N for data that must be fresh:** stale reads in production that look like random bugs.
- **LWW with clock skew:** a node with a fast clock wins every conflict and real updates vanish. Use NTP closely monitored, or hybrid logical clocks, or avoid LWW for important data.
- **Deleted items coming back:** a delete is lost to a concurrent add or to a replica that missed the delete; fixed by tombstones kept long enough, and OR-sets.
- **Sibling explosion:** an application never merges siblings and they pile up.

## 7. In the interview

**When to bring it up:** when you design a key-value store, a multi-region system with local writes, a shopping cart, or anything collaborative or offline-first.

**30-second version:** "Each key has 3 replicas. Writes and reads use QUORUM, so 2 of 3, which tolerates one replica down and gives fresh reads since 2 + 2 > 3. Replicas converge through read repair, hinted handoff and Merkle-tree anti-entropy. The cart is an OR-set CRDT, so concurrent adds from two devices merge instead of one overwriting the other."

**Follow-ups:** What if two replicas are down? Why is last-writer-wins dangerous? How do version vectors detect concurrency? What is a sloppy quorum?

## 8. Practice

<details><summary>Q1. N = 5. You need writes to survive 2 replica failures and reads to always see the latest write. Pick W and R.</summary>

To allow 2 failures for writes, W ≤ 3. For overlap, R + W > 5, so with W = 3, R ≥ 3. W = 3, R = 3: both reads and writes tolerate 2 replicas down, and they always overlap.

</details>

<details><summary>Q2. A like counter is stored as a single integer with last-writer-wins across regions. Likes go missing. Why, and what is better?</summary>

Two regions read 100, each adds one and writes 101; LWW keeps one of them, so a like is lost. Use a PN-counter CRDT: each region increments its own entry, and the total is the sum of all entries, so concurrent increments never overwrite each other. Or send increments as events and aggregate them.

</details>

## 9. Related

- Concepts: [replication](replication.md), [CAP and consistency](cap-consistency.md), [consensus](consensus.md), [Merkle tree](merkle-tree.md), [gossip](gossip.md)
- Problems: key-value store, shopping cart, collaborative docs, chat

## References

- DeCandia et al., "Dynamo: Amazon's Highly Available Key-value Store", SOSP 2007. https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
- Shapiro et al., "Conflict-free Replicated Data Types", 2011. https://hal.inria.fr/inria-00609399/document
- Apache Cassandra documentation, "Tunable consistency". https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html
- Kleppmann, "Designing Data-Intensive Applications", chapter 5 (leaderless replication). https://dataintensive.net/
