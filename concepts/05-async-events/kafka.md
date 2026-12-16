# Kafka architecture and guarantees

> Module 5: Async and events · Depth: deep dive · Used in: news feed, metrics and logging pipeline, ad click aggregation, ride sharing (location stream), notification system, change data capture

**In one line:** Kafka is a replicated, partitioned, append-only log: producers append events, and any number of consumer groups read them at their own pace by tracking an offset.

<!-- anim: kafka-groups -->

## 1. The problem it solves

A large company has hundreds of services producing events (clicks, orders, location updates, database changes) and dozens of systems that want them (search indexing, analytics, fraud detection, caches, a data lake). Point-to-point connections between them grow as producers × consumers and break constantly. Classic queues help, but they delete a message once one consumer handles it, so a second team that wants the same data needs a second copy, and nobody can replay last week's events after fixing a bug.

Kafka gives one central, durable stream per kind of event. Producers write once. Each consuming team reads the whole stream independently, at its own speed, from wherever it wants to start, including the past. And it does this at millions of events per second.

## 2. Intuition

Think of a ship's logbook rather than a mailbox. Entries are written in order at the end and never changed. Anyone can read the logbook, and each reader keeps a bookmark (the offset) of where they got to. Reading doesn't remove entries, so the captain, the navigator and an auditor can all read it at different speeds. Because one logbook would be too slow to write, the ship keeps several logbooks side by side (partitions), and entries about the same subject always go into the same book, so they stay in order. Each book is copied to other ships (replication) in case one sinks.

## 3. How it works

### Topics, partitions and offsets

- A **topic** is a named stream, such as `orders` or `page-views`.
- Each topic is split into **partitions**. A partition is an ordered, append-only log stored on disk. Each record gets the next **offset** (0, 1, 2, …) in its partition.
- **Order is guaranteed only within a partition**, not across a topic.
- The producer picks the partition: by hashing the record's **key** (`hash(key) mod partitions`), or round robin (sticky batches) if there is no key. Records with the same key, such as all events for `order-9`, always go to the same partition and stay in order.
- Records are kept for a **retention** period (say 7 days) or up to a size, regardless of whether anyone read them. **Log compaction** is an alternative: keep only the latest record per key, which turns the topic into a durable table of current values.

### Brokers and replication

- A cluster has several **brokers** (servers). Each partition has one **leader** and some **followers** on other brokers, set by the replication factor (usually 3).
- All reads and writes for a partition go to its leader (followers can serve reads in newer versions, for nearby consumers). Followers pull from the leader to stay in sync.
- The **in-sync replicas (ISR)** are the replicas that are caught up. A record is **committed** once every replica in the ISR has it; the **high watermark** marks the last committed offset, and consumers can read only up to it.
- If a leader fails, the controller elects a new one from the ISR, so no committed record is lost. Modern Kafka runs its own Raft-based controller quorum (**KRaft**) instead of ZooKeeper.

### Producer durability settings

| Setting | Meaning | Trade-off |
| --- | --- | --- |
| `acks=0` | Don't wait for any acknowledgement | Fastest; data lost silently on errors |
| `acks=1` | Leader has written it | Lost if the leader dies before followers copy it |
| `acks=all` with `min.insync.replicas=2` | Every in-sync replica has it, and there are at least 2 | Durable against one broker loss; writes fail (rather than lose data) if too few replicas are in sync |
| `enable.idempotence=true` | Broker drops duplicate retries using a producer id and sequence number | No duplicates from producer retries; on by default in recent versions |

### Consumer groups

- Consumers that share a `group.id` form a **consumer group**. Each partition is assigned to exactly one consumer in the group, so the group shares the work.
- Parallelism is capped by the partition count: with 6 partitions, a 7th consumer sits idle.
- Different groups are independent. The search indexer and the fraud detector each read every record.
- Each group **commits offsets** (stored in an internal topic, `__consumer_offsets`) to record its progress. After a crash or **rebalance**, a partition's new owner resumes from the last committed offset, so anything processed but not committed is read again: at-least-once by default.
- **Consumer lag** = latest offset minus committed offset. It is the key health metric.

### Why it is fast

- **Sequential disk I/O:** appending to the end of a file and reading forward is very fast, even on spinning disks.
- **Page cache:** Kafka relies on the operating system's file cache, so recent data is usually read from memory.
- **Zero-copy:** data goes from the page cache straight to the network socket without passing through the application.
- **Batching and compression:** producers send records in batches, compressed together (lz4, zstd), which raises throughput a lot for a few ms of extra latency (`linger.ms`).

### Exactly-once in Kafka

Idempotent producers stop duplicates from producer retries. **Transactions** let a producer write to several partitions and commit consumer offsets atomically, so a read-process-write job that consumes from Kafka and produces back to Kafka can be exactly-once (Kafka Streams uses this). Consumers must use `isolation.level=read_committed` to skip aborted writes. This guarantee stops at Kafka's boundary: writing to an external database or calling an API still needs idempotency on that side. See [Idempotency and exactly-once](idempotency.md).

## 4. Architecture diagram

```mermaid
flowchart TB
    P1[Order service<br/>producer]:::svc --> T
    P2[Payment service<br/>producer]:::svc --> T
    subgraph T[Topic orders: 6 partitions, replication factor 3]
        B1[Broker 1<br/>leads P0 P3]:::queue
        B2[Broker 2<br/>leads P1 P4]:::queue
        B3[Broker 3<br/>leads P2 P5]:::queue
    end
    KR[KRaft controller quorum<br/>metadata and leader election]:::edge -.-> T
    T --> G1[Group search-indexer<br/>3 consumers]:::svc
    T --> G2[Group fraud-detector<br/>6 consumers]:::svc
    T --> G3[Group data-lake-sink<br/>Kafka Connect]:::svc
    G1 --> ES[(Search index)]:::db
    G2 --> FDB[(Fraud DB)]:::db
    G3 --> S3[(Object storage)]:::db
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 5. Workflow

### Happy path: produce and consume one event

```mermaid
sequenceDiagram
    participant P as Producer
    participant L as Leader of P2
    participant F as Followers
    participant C as Consumer in group search
    P->>P: key order-9, hash mod 6 = partition 2
    P->>L: produce batch, acks=all
    L->>L: append at offset 5120
    F->>L: fetch from 5120
    L-->>F: records
    Note over L: all ISR have 5120<br/>high watermark = 5120
    L-->>P: ack offset 5120
    C->>L: fetch partition 2 from offset 5120
    L-->>C: record order-9
    C->>C: index the order
    C->>L: commit offset 5121 for group search
```

### Failure path: a consumer dies mid-batch

1. Consumer 2 in the group has processed offsets 300 to 349 of partition 4 but committed only up to 320.
2. It stops sending heartbeats. After the session timeout, the group coordinator starts a **rebalance** and gives partition 4 to consumer 3.
3. Consumer 3 starts at the committed offset, 320, and reprocesses 320 to 349. Those records are processed twice.
4. If processing is idempotent (upserts by id, dedup table), the duplicates are harmless.
5. Rebalances pause consumption briefly. Cooperative (incremental) rebalancing and static group membership reduce how much stops and how often.

<!-- anim: kafka-replication -->

## 6. Animation and simulator

In the simulator at the top of the page, produce a few events with the same key and watch them land in the same partition, in order. Add consumers until there are more than 6 and see one go idle. Remove a consumer and see its partitions move to others. Press "Consume" to move the committed offsets, which shrinks each partition's lag; note that consumed records stay in the log.

The stepper above shows how `acks=all` and the in-sync replica set protect writes, and how a new leader is chosen when a broker dies.

## 7. Variants and trade-offs

### Choosing the partition count

| Fewer partitions | More partitions |
| --- | --- |
| Less overhead per broker, faster leader elections | More consumer parallelism and higher throughput |
| Lower end-to-end latency for small topics | More files, more memory, longer recovery after a broker failure |
| Easier ordering | Adding partitions later changes `hash(key) mod N`, breaking per-key ordering during the change |

Rule of thumb: partitions = target throughput ÷ throughput one consumer can handle, rounded up with room to grow, often 12 to 100 for a busy topic. Pick it up front, because increasing it later reshuffles keys.

### Kafka vs a classic queue

| Need | Better choice |
| --- | --- |
| Several independent readers of the same events | Kafka |
| Replay after a bug, or a new consumer reading history | Kafka |
| Per-key ordering at high throughput | Kafka |
| Per-message retries, delays, priorities | Classic queue (SQS, RabbitMQ) |
| One slow message must not block others behind it | Classic queue (in Kafka a stuck record blocks its partition) |
| Small scale, no ops team | Managed queue (SQS) or managed Kafka |

### Retries in Kafka

Because a partition is processed in order, a consumer can't skip a failing record without a plan. Common approach: on failure, publish the record to a **retry topic** (with a delay, such as `orders.retry.1m`, `orders.retry.10m`), commit the original offset and move on; after the last retry, publish to a **dead-letter topic**. Use this only when per-key ordering can tolerate it.

## 8. Numbers to remember

| Item | Rough value |
| --- | --- |
| Throughput per broker | Hundreds of MB per second of writes |
| End-to-end latency | A few ms to tens of ms, depending on batching |
| Typical replication factor | 3, with `min.insync.replicas=2` |
| Default retention | 7 days |
| Default max record size | About 1 MB |
| Large deployments | Trillions of messages per day (LinkedIn), thousands of brokers |

Example sizing: 1 million events per second at 500 bytes is 500 MB per second, or 1.5 GB per second with replication factor 3. Over 7 days that is about 500 MB × 86,400 × 7 ≈ 300 TB before replication, or 900 TB with it. Compression often cuts this by 3 to 5 times.

## 9. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Hot partition | One key (a celebrity, a big customer) sends most traffic to one partition; one consumer falls behind | Better key (add a suffix to spread a hot key), or route that key separately |
| Rebalance storms | Slow processing exceeds `max.poll.interval.ms`, the consumer is kicked out, rebalance, repeat | Smaller batches, longer poll interval, cooperative rebalancing, static membership |
| Duplicates after rebalance | Uncommitted but processed records are processed again | Idempotent consumers; commit after processing |
| Data loss with `acks=1` | Leader acks then dies before followers copy | `acks=all`, `min.insync.replicas=2`, unclean leader election off |
| Unbounded lag | Consumers can't keep up; data reaches retention and is deleted before it is read | Alert on lag and on time to retention; add partitions and consumers early |
| Stuck record | One record always fails and blocks its partition | Retry topics and a dead-letter topic |

## 10. Used in practice

- **LinkedIn:** built Kafka to move activity and metrics data between systems; it now handles trillions of messages a day.
- **Uber:** uses Kafka for trip events, driver locations and logs, with replication between regions.
- **Netflix:** uses Kafka for its event pipeline that feeds real-time processing and the data warehouse.
- **Change data capture:** Debezium reads a database's write-ahead log and publishes each row change to Kafka, so other systems (caches, search) stay in sync without dual writes.

## 11. In the interview

**When to bring it up:** for high-volume event streams (clicks, locations, logs, metrics), when several systems need the same events, when replay matters, or for change data capture. Be specific: name the topic, the partition key and the consumer groups.

**30-second explanation:** "Location updates go to a Kafka topic `driver-locations` with 64 partitions, keyed by driver id so each driver's updates stay in order. Producers use `acks=all` with idempotence. The matching service and the analytics sink are separate consumer groups, so each reads everything at its own pace. Consumers are idempotent because delivery is at least once, and we alert when lag passes 30 seconds."

**Follow-ups interviewers ask:**

- How is ordering guaranteed? (Only within a partition; choose the key so related events share a partition.)
- What happens when a broker dies? (A new leader is elected from the ISR; with `acks=all` no acknowledged write is lost.)
- How do you get exactly-once? (Idempotent producer plus transactions inside Kafka; idempotent writes outside it.)
- How many partitions? (From target throughput per consumer, with headroom; changing later reshuffles keys.)

## 12. Practice

<details><summary>Q1. A topic has 12 partitions. The consumer group has 20 consumers, but lag still grows. What is going on?</summary>

Only 12 consumers can be active: each partition is owned by one consumer in a group, so 8 consumers are idle. Lag growing means each of the 12 active consumers is too slow. Options: make processing faster (batch writes, more threads inside a consumer for independent keys), increase the partition count (accepting that key-to-partition mapping changes), or check for a hot partition where one key dominates. Adding more consumers will not help.

</details>

<details><summary>Q2. You need every event for a given order to be processed in order, but some orders get far more events than others. How do you design the key and partitions?</summary>

Key by order id, so each order's events land in one partition and are read in order by one consumer. Use enough partitions (say 48 or more) that many orders spread across them. A single huge order still lives in one partition; if one order can dominate, check whether strict order is needed for all its events or only per sub-entity (for example per line item), and key on that finer id. Within a consumer, you can process different keys of the same partition in parallel threads as long as each key's events stay in sequence.

</details>

<details><summary>Q3. A bug in the search indexer wrote wrong data for the past 3 days. How does Kafka help you recover?</summary>

As long as retention is longer than 3 days, fix the bug, then reset the search-indexer group's offsets to a timestamp 3 days ago (`kafka-consumer-groups --reset-offsets --to-datetime`) and let it reprocess. Other consumer groups are unaffected because each has its own offsets. The indexer must be idempotent (upsert by document id) so replaying produces the right final state. With a classic queue, those messages would have been deleted after the first processing.

</details>

## 13. Related

- Concepts: [Message queue fundamentals](message-queues.md), [Stream processing](stream-processing.md), [Event sourcing and CQRS](event-sourcing-cqrs.md), [Idempotency and exactly-once](idempotency.md), [Replication](../03-distributing-data/replication.md), [Consensus](../03-distributing-data/consensus.md)
- Problems: ad click aggregator, metrics and logging pipeline, ride sharing, news feed, notification system

## References

- Kreps, Narkhede and Rao, "Kafka: a Distributed Messaging System for Log Processing", NetDB 2011. https://www.microsoft.com/en-us/research/wp-content/uploads/2017/09/Kafka.pdf
- Apache Kafka documentation, "Design". https://kafka.apache.org/documentation/#design
- Kreps, "The Log: What every software engineer should know about real-time data's unifying abstraction", 2013. https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying
- Confluent blog, "Exactly-Once Semantics Are Possible: Here's How Kafka Does It". https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/
- KIP-500, "Replace ZooKeeper with a Self-Managed Metadata Quorum". https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum
