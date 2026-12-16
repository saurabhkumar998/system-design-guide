# Stream processing basics

> Module 5: Async and events · Depth: standard · Used in: ad click aggregation, metrics monitoring, fraud detection, top-K trending, ride sharing (surge pricing), real-time leaderboards

**In one line:** stream processing computes results continuously over events as they arrive, grouping them into time windows and keeping state, instead of waiting to run a batch job over a finished dataset.

<!-- anim: stream-windows -->

## 1. The problem it solves

Batch jobs answer questions hours later: "how many clicks did each ad get yesterday?" Many products need the answer within seconds: stop a fraudulent card before the next charge, raise surge pricing while the crowd is still at the stadium, show a live trending list, alert on an error spike now. Polling a database every few seconds does not scale to millions of events per second. A stream processor reads events from a log such as Kafka, keeps running aggregates in memory or local storage, and emits results as soon as they are ready.

## 2. Intuition

Think of a traffic counter at a junction. A batch approach films the junction all day and counts cars at midnight. A streaming approach has someone clicking a counter as cars pass and writing down the total every minute (a window). Some cars are reported late, because a camera uploads its footage a few seconds behind; the counter waits a little before closing each minute's total (the watermark), and decides what to do with any car reported after that (late data).

## 3. How it works

### Event time vs processing time

- **Event time:** when the event really happened (the click's timestamp on the phone).
- **Processing time:** when the processor sees it.
- They differ because of network delays, retries, and phones that were offline. Grouping by processing time is simple but gives wrong answers when events are delayed. Grouping by event time is correct but needs a way to decide when a window is complete.

### Windows

| Window | Shape | Example |
| --- | --- | --- |
| Tumbling | Fixed size, no overlap: [0, 10), [10, 20) | Clicks per ad per minute |
| Hopping (sliding by a step) | Fixed size, starts every step, so windows overlap | 5-minute average updated every minute |
| Sliding (per event) | Window ends at each event | "More than 3 failed logins in any 60 seconds" |
| Session | Grows while events keep arriving; closes after a gap of inactivity | One browsing session per user, gap 30 minutes |

### Watermarks and late data

A **watermark** is the processor's claim that "no more events older than time T are expected." A common rule is "the latest event time seen, minus 5 seconds". When the watermark passes the end of a window, the window's result is emitted. Events arriving after that are **late**. You can:

- allow a grace period (**allowed lateness**) and emit an updated result,
- drop them and count how many were dropped,
- or send them to a side output and fix the totals in a later batch job.

### State and fault tolerance

Counting, joining or detecting patterns needs **state**: counts per key, the last location per driver. Stream processors partition state by key (like Kafka partitions), keep it in memory or an embedded store (RocksDB), and save it with periodic **checkpoints** to durable storage. After a crash, a task restores the last checkpoint and rewinds its input to the matching Kafka offsets, so results are as if nothing failed. Flink's checkpoints, combined with transactional sinks, give exactly-once results.

### Common operations

- **Stateless:** filter, map, enrich from a lookup table, route.
- **Aggregations:** counts, sums, top K per window.
- **Joins:** stream to table (enrich each click with ad metadata) and stream to stream within a time bound (match an ad impression with a click within 10 minutes).
- **Pattern detection:** sequences such as "password reset then large transfer within 5 minutes".

### Diagram

```mermaid
flowchart TB
    APP[Apps and services]:::client --> K1[Kafka topic: clicks]:::queue
    DB[(Ads DB)]:::db -.CDC.-> K2[Kafka topic: ads, compacted]:::queue
    K1 --> F[Stream job: Flink<br/>key by ad id, 1-minute event-time windows]:::svc
    K2 --> F
    F <--> ST[(Local state<br/>RocksDB)]:::cache
    ST -.checkpoint every 30 s.-> CK[(Checkpoint storage<br/>object store)]:::db
    F --> K3[Kafka topic: clicks per minute]:::queue
    K3 --> OLAP[(OLAP store<br/>dashboards)]:::db
    F -.late events side output.-> LATE[Late events topic]:::bad
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Workflow: one click, one window

```mermaid
sequenceDiagram
    participant K as Kafka clicks
    participant T as Task for partition 3
    participant S as State store
    participant O as Output topic
    K->>T: click ad 42 at 10:00:07
    T->>S: count for ad 42, window 10:00 = 118
    K->>T: more events, latest at 10:01:06
    Note over T: watermark = 10:01:06 minus 5 s = 10:01:01<br/>window 10:00 to 10:01 is complete
    T->>O: ad 42, 10:00 to 10:01, 118 clicks
    T->>S: clear window 10:00
    Note over T: every 30 s a checkpoint saves state and offsets
```

## 4. Variants and trade-offs

| Choice | Option A | Option B |
| --- | --- | --- |
| Engine | Flink: true streaming, event time, large state, exactly-once | Spark Structured Streaming: micro-batches, shares code with batch jobs |
| Library vs cluster | Kafka Streams: a library inside your service, no separate cluster | Flink or Spark: separate cluster, more power for big jobs |
| Architecture | Lambda: a streaming layer for speed plus a batch layer for correctness | Kappa: streaming only, replay the log to recompute |
| Window close | Short watermark delay: fast results, more late events | Long delay: complete results, slower |
| Accuracy | Exact counts with full state | Sketches (HyperLogLog, Count-Min) for approximate distinct counts and top K in little memory |

## 5. In the interview

**When to bring it up:** whenever the problem says "real time", "live", "trending", "within seconds", or counts over a time period at high volume (ad clicks, metrics, top K, fraud).

**30-second explanation:** "Clicks go into Kafka keyed by ad id. A Flink job aggregates them in 1-minute tumbling windows by event time, with a watermark 10 seconds behind the latest event and 1 minute of allowed lateness. State is in RocksDB with checkpoints every 30 seconds, and the sink is transactional, so counts are exactly once. Results go to an OLAP store for dashboards. A nightly batch job over the raw events reconciles any events that arrived even later."

**Follow-ups interviewers ask:**

- How do you handle late events? (Watermark with allowed lateness; side output for very late ones; batch reconciliation.)
- What happens if the job crashes? (Restore from the last checkpoint and replay from the saved offsets.)
- How do you handle a hot key? (Pre-aggregate with a random salt in a first stage, then combine per real key.)

## 6. Practice

<details><summary>Q1. Your dashboard shows fewer ad clicks per minute than the billing report generated the next day. Why might that be?</summary>

The streaming job closes each window when the watermark passes it and drops events that arrive later than the allowed lateness. Mobile clients that were offline send clicks minutes or hours later, and those are counted in the next-day batch but not in the live windows. Fixes: count dropped late events as a metric, increase allowed lateness (emitting updated results), send late events to a side output that corrects the stored totals, and present the dashboard as provisional with billing from the reconciled batch.

</details>

<details><summary>Q2. Design "trending hashtags in the last 10 minutes, updated every minute" for 100,000 posts per second.</summary>

Read posts from Kafka, extract hashtags, and key by hashtag. Use hopping windows of 10 minutes that advance every minute. To handle very popular tags, first pre-aggregate locally in each task for a few seconds (or salt the key), then combine counts per hashtag. Keep a top K (say 100) per window in a second stage that receives the per-hashtag counts, using a min-heap. With a huge long tail, use a Count-Min sketch plus a heap of candidates to bound memory. Write each minute's top list to a cache that the app reads.

</details>

## 7. Related

- Concepts: [Kafka](kafka.md), [Message queue fundamentals](message-queues.md), [Idempotency and exactly-once](idempotency.md), [OLTP vs OLAP](../02-databases/oltp-vs-olap.md), time-series storage
- Problems: ad click aggregator, top-K trending, metrics monitoring, fraud detection, ride sharing surge pricing

## References

- Akidau et al., "The Dataflow Model", VLDB 2015. https://research.google/pubs/the-dataflow-model-a-practical-approach-to-balancing-correctness-latency-and-cost-in-massive-scale-unbounded-out-of-order-data-processing/
- Akidau, "Streaming 101: The world beyond batch", O'Reilly, 2015. https://www.oreilly.com/radar/the-world-beyond-batch-streaming-101/
- Apache Flink documentation, "Timely Stream Processing". https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/
- Carbone et al., "State Management in Apache Flink", VLDB 2017. https://www.vldb.org/pvldb/vol10/p1718-carbone.pdf
- Kreps, "Questioning the Lambda Architecture", 2014. https://www.oreilly.com/radar/questioning-the-lambda-architecture/
