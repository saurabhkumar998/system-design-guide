# Design a distributed message broker

> Tier: Arch 25 · Difficulty: hard · Concepts: [Kafka](../../concepts/05-async-events/kafka.md), [message queues](../../concepts/05-async-events/message-queues.md), [replication](../../concepts/03-distributing-data/replication.md), [write-ahead log](../../concepts/07-storage/wal.md), [consensus](../../concepts/03-distributing-data/consensus.md)

**In one line:** build a Kafka-like system where producers append messages to partitioned, replicated logs and many independent consumer groups read them in order, at millions of messages per second, without losing acknowledged data.

<!-- anim: mb-flow -->

## 1. Clarify requirements

**Functional**

- Topics split into partitions; producers publish messages with an optional key (same key goes to the same partition, preserving order).
- Consumers in a group share a topic's partitions; each group reads everything independently and tracks its own offsets.
- Messages are kept for a retention period (time or size), or compacted to the latest value per key.
- Replay: a consumer can rewind to an earlier offset or timestamp.

**Non-functional**

- Throughput: 2 million messages per second in, 6 million out, average 1 KB.
- Durability: an acknowledged message survives the loss of any one broker (replication factor 3).
- Ordering within a partition; no global ordering.
- p99 end-to-end latency under 50 ms; brokers can be added without downtime.

**Out of scope:** exactly-once stream processing frameworks (mention transactions), a schema registry, cross-region mirroring (mention as an extension).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Ingress | 2M × 1 KB | 2 GB/s |
| Replication traffic | 2 GB/s × 2 followers | 4 GB/s |
| Egress to consumers | 3 groups × 2 GB/s | 6 GB/s |
| Disk for 7 days | 2 GB/s × 604,800 s × 3 replicas | About 3.6 PB |
| Brokers | 3.6 PB ÷ 12 TB, at 70% full | About 430 brokers, so retention decides |

<!-- anim: mb-size -->

Before designing, notice that disk for retention, not CPU, decides the cluster size. That is why tiered storage (old segments moved to object storage) matters at this scale.

## 3. API design

```text
# Producer
produce(topic, partition?, key?, value, headers) -> {partition, offset}
   settings: acks = 0 | 1 | all, idempotence = on, batch.size, linger.ms, compression

# Consumer
subscribe(group, [topics])          -> partitions assigned by the group coordinator
poll(timeout)                       -> records from current positions
commit({partition: offset})         -> stored in an internal offsets topic
seek(partition, offset | timestamp)

# Admin
create_topic(name, partitions: 48, replication: 3, retention: "7d", cleanup: "delete" | "compact")
```

Wire protocol: binary over long-lived TCP, requests pipelined, data sent in compressed batches. Batching is the single biggest throughput lever.

## 4. Data model

```mermaid
erDiagram
    TOPIC {
        string name PK
        int partitions
        int replication_factor
        string cleanup_policy
        string retention
    }
    PARTITION {
        string topic FK
        int partition_id PK
        int leader_broker
        string isr "in-sync replica ids"
        int leader_epoch
        bigint high_watermark
    }
    SEGMENT {
        string file "00000000000001040000.log"
        bigint base_offset
        string index_file "offset to byte position"
        string time_index_file
    }
    GROUP_OFFSET {
        string group PK
        string topic PK
        int partition PK
        bigint committed_offset
    }
    TOPIC ||--o{ PARTITION : has
    PARTITION ||--o{ SEGMENT : stores
```

A partition on disk is a directory of segment files. Each segment has a sparse index (every few KB, offset to file position), so finding offset N is a binary search plus a short scan. Metadata (topics, leaders, in-sync sets) lives in a small Raft-replicated controller quorum.

<!-- anim: mb-log -->

## 5. High-level design

```mermaid
flowchart TB
    P[Producers<br/>batch, compress, key to partition]:::client --> B1
    P --> B2
    subgraph Cluster[Broker cluster]
      B1[(Broker 1<br/>leader P0, follower P1)]:::queue
      B2[(Broker 2<br/>leader P1, follower P2)]:::queue
      B3[(Broker 3<br/>leader P2, follower P0)]:::queue
    end
    B1 <-.follower fetch.-> B2
    B2 <-.follower fetch.-> B3
    B3 <-.follower fetch.-> B1
    CTRL[Controller quorum<br/>Raft: metadata, leaders]:::edge -.-> Cluster
    B1 --> G1[Consumer group: billing]:::svc
    B2 --> G1
    B3 --> G2[Consumer group: analytics]:::svc
    B3 -.old segments.-> OBJ[(Object storage<br/>tiered storage)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Produce with acks=all

```mermaid
sequenceDiagram
    participant P as Producer
    participant L as Leader
    participant F as Follower
    participant C as Consumer
    P->>L: produce batch (producer id, sequence 17)
    L->>L: append to active segment, page cache
    F->>L: fetch from offset 1042
    L-->>F: batch
    F->>L: fetch from 1043 (confirms 1042)
    L->>L: high watermark = 1043
    L-->>P: ack offset 1042
    C->>L: fetch from committed offset
    L-->>C: records up to high watermark
```

1. The producer hashes the key to a partition, batches messages for a few milliseconds, compresses, and sends to that partition's leader.
2. The leader appends to its log (page cache, flushed asynchronously) and waits until every in-sync follower has fetched the batch; then it advances the high watermark and acks.
3. Consumers fetch from their committed offset up to the high watermark, process, and commit the next offset.
4. Failure path: if the leader dies, the controller elects a new leader from the in-sync set and increments the leader epoch; clients refresh metadata. A follower that falls too far behind is removed from the in-sync set so it doesn't slow writes.

## 6. Deep dives

### Deep dive 1: why a log is fast

- **Sequential I/O:** appends and in-order reads hit disk sequentially; even spinning disks do hundreds of MB/s.
- **Page cache:** the broker doesn't cache messages itself; the operating system does. Consumers that keep up read from memory.
- **Zero-copy:** `sendfile` moves bytes from page cache to the socket without copying through the application.
- **Batching and compression** end to end: the broker stores the producer's compressed batch as is and hands it to consumers.
- Messages aren't deleted on consumption; retention deletes whole segment files, which is cheap.

### Deep dive 2: durability, replication and leader election

<!-- anim: kafka-replication -->

- `acks=all` plus `min.insync.replicas=2` with replication factor 3: a write is acknowledged only when at least two replicas have it, so one broker loss loses nothing acknowledged.
- The in-sync replica (ISR) set is dynamic: slow followers are dropped and re-added once caught up. This gives quorum-like safety without waiting for the slowest replica.
- **Unclean leader election** (allowing an out-of-sync replica to lead) trades data loss for availability; turn it off for important topics.
- Leader epochs let a returning old leader truncate its divergent tail instead of keeping messages nobody acknowledged.
- The controller itself runs on Raft (KRaft), replacing ZooKeeper, so metadata changes are a replicated log too.

### Deep dive 3: consumer groups, ordering and delivery semantics

<!-- anim: kafka-groups -->

- Each partition goes to exactly one consumer in a group, so parallelism is capped by the partition count; choose partitions for future peak consumer count.
- Rebalancing (consumers join or leave) pauses consumption; cooperative incremental rebalancing moves only the partitions that must move.
- **At-least-once:** process then commit. **At-most-once:** commit then process. **Exactly-once:** idempotent producers (producer id plus sequence numbers) and transactions that write outputs and offsets atomically.
- Hot keys make hot partitions: add a suffix to spread them if per-key order allows it.

<!-- anim: exactly-once -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      P1[Producers]:::client --> Q1[(3 brokers, 12 partitions)]:::queue --> C1[Consumers]:::svc
    end
    subgraph X100[100x]
      P2[Producers with batching]:::client --> Q2[(400+ brokers, thousands of partitions<br/>rack-aware replicas)]:::queue
      Q2 --> C2[Many consumer groups]:::svc
      Q2 -.tiered storage.-> O2[(Object storage)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Disk for retention | Petabytes | Tiered storage, compaction, shorter retention |
| Consumer parallelism | More consumers than partitions | Plan partitions up front; adding them reshuffles keys |
| Lagging consumer reads old data | Cache misses evict hot pages | Separate clusters or tiered storage for replays |
| Metadata size | Hundreds of thousands of partitions | Raft controller, fewer bigger partitions |
| Rack or zone loss | Replicas in one zone | Rack-aware replica placement |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Log with consumer offsets | Delete on ack (classic queue) | Many groups, replay, higher throughput |
| Pull consumers | Broker pushes | Consumers control their pace; batching |
| Order per partition only | Global order | Global order caps throughput at one machine |
| ISR with acks=all | Wait for all replicas or majority quorum | Durable without waiting for a stuck follower |
| Page cache, async flush | fsync every message | Replication across machines gives durability more cheaply |

## 9. Senior signals

- Explains why a log is fast (sequential I/O, page cache, zero-copy, batching).
- Is precise about when a write is acknowledged and what can be lost under which settings.
- Knows the partition count caps consumer parallelism and is hard to change.
- Separates delivery semantics and explains how exactly-once is built.
- Sizes the cluster and notices retention dominates.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify ordering, durability, throughput, retention |
| 5 to 10 | Estimate bandwidth and disk |
| 10 to 15 | API and the log model (topics, partitions, offsets) |
| 15 to 25 | High-level design: brokers, replication, controller |
| 25 to 33 | Storage internals: segments, indexes, page cache |
| 33 to 41 | Consumer groups, rebalancing, delivery semantics |
| 41 to 45 | Scaling, tiered storage, multi-region mirroring |

**Common mistakes:** promising global ordering; deleting messages on read; ignoring what "acknowledged" means; too few partitions; forgetting consumer lag and retention interplay.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Publish and subscribe | Plus ordering, retention | Plus durability level, throughput, replay |
| Estimation | None | Ingress | Ingress, egress, disk, broker count |
| Log model | Queue | Partitions and offsets | Segments, indexes, retention, compaction |
| Replication | None | Leader and followers | ISR, acks, high watermark, leader epochs |
| Consumers | One consumer | Groups | Rebalancing, parallelism limit, lag |
| Delivery semantics | Ignored | At-least-once | All three, idempotent producer, transactions |
| Performance | Ignored | Batching | Sequential I/O, page cache, zero-copy, tiered storage |

## 12. Concepts used

- [Kafka](../../concepts/05-async-events/kafka.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Consensus](../../concepts/03-distributing-data/consensus.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)

## References

- Kreps, Narkhede, Rao, "Kafka: a Distributed Messaging System for Log Processing", NetDB 2011. https://notes.stephenholiday.com/Kafka.pdf
- Apache Kafka documentation, "Design". https://kafka.apache.org/documentation/#design
- KIP-500, "Replace ZooKeeper with a Self-Managed Metadata Quorum". https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum
- KIP-405, "Kafka Tiered Storage". https://cwiki.apache.org/confluence/display/KAFKA/KIP-405%3A+Kafka+Tiered+Storage
