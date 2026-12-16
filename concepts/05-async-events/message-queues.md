# Message queue fundamentals

> Module 5: Async and events · Depth: deep dive · Used in: notification system, email service, video processing, order processing, web crawler, news feed fan-out, payment system

**In one line:** a message queue lets one service hand work or news to another without waiting for it, so the two can run at different speeds, fail independently and scale separately.

<!-- anim: queue-vs-pubsub -->

## 1. The problem it solves

When service A calls service B directly and waits, three things go wrong as the system grows:

- **A is only as fast as B.** If sending a welcome email takes 2 seconds, the sign-up request takes 2 seconds.
- **A fails when B fails.** If the email provider is down, sign-ups fail too, even though the email could have been sent later.
- **Spikes hit everyone.** A flash sale that brings 10 times the usual orders sends 10 times the load to every downstream service at the same moment.

A queue sits between them. A puts a message on the queue and returns immediately. B takes messages at its own pace. If B is down, messages wait. If traffic spikes, the queue grows for a while and B catches up afterwards. This is **temporal decoupling** (A and B need not be up at the same time) and **load levelling** (B sees a smooth rate, not the spike).

## 2. Intuition

A restaurant does not make the waiter stand in the kitchen until each dish is cooked. The waiter clips the order ticket to a rail (the queue) and goes back to the tables. Cooks take tickets from the rail in order, and if the dinner rush brings more tickets than they can handle, the rail just gets longer. Adding a cook (consumer) makes the rail shorter faster. A cook who drops a dish puts the ticket back on the rail (no acknowledgement, so it is redelivered). A ticket nobody can cook, say for a dish that is no longer on the menu, goes to the manager's tray (the dead-letter queue) instead of blocking the rail.

## 3. How it works

### The parts

- **Producer:** sends messages. **Consumer:** receives and processes them. **Broker:** the server that stores messages in between (RabbitMQ, Amazon SQS, Kafka, Google Pub/Sub, ActiveMQ, NATS).
- **Message:** a small payload (usually under 256 KB to 1 MB) plus headers such as an id, a timestamp, a type and a correlation id. Put large data in object storage and send a reference.
- **Queue:** messages for competing consumers; each message goes to one of them.
- **Topic:** messages for subscribers; each subscriber (or subscriber group) gets every message.

### Two messaging models

| | Work queue (point to point) | Publish / subscribe |
| --- | --- | --- |
| Who gets a message | Exactly one consumer from the pool | Every subscriber gets a copy |
| Meaning of a message | A task: "resize image 7" | A fact: "order 9 was placed" |
| Scaling | Add consumers to process faster | Add subscribers without changing the producer |
| Examples | SQS queue, RabbitMQ queue, Celery | SNS, Kafka topic with several consumer groups, RabbitMQ fanout exchange |

Most real systems combine them: a topic fans out to one queue per subscribing service, and each service runs several competing workers on its own queue.

### Two broker designs

| | Classic queue (RabbitMQ, SQS) | Log (Kafka, Kinesis, Pulsar) |
| --- | --- | --- |
| Storage | Message deleted once acknowledged | Messages kept for a retention period (days, or forever) |
| Consumer position | Broker tracks each message's state | Each consumer group tracks an offset in the log |
| Replay | Not possible once consumed | Rewind the offset and read again |
| Ordering | Per queue, weakened by parallel consumers and redelivery | Strict per partition |
| Routing | Rich: per-message routing keys, priorities, delays | Simple: topic and partition by key |
| Best for | Task distribution, per-message retries and delays | Event streams, many independent readers, high throughput, replay |

The [Kafka page](kafka.md) covers the log design in depth. This page focuses on ideas that apply to both.

### Delivery guarantees

| Guarantee | How it happens | Risk |
| --- | --- | --- |
| At most once | Acknowledge (or commit) before processing | A crash loses the message |
| At least once | Process, then acknowledge | A crash after processing but before the ack causes a duplicate |
| Exactly once | At least once plus deduplication or a transaction that covers both the effect and the ack | Only holds within the boundary that the transaction or dedup covers |

At least once is the normal choice. It means **every consumer must be idempotent**: processing the same message twice must have the same effect as processing it once. See [Idempotency and exactly-once](idempotency.md).

### Acknowledgements and visibility timeouts

When a consumer receives a message, the broker does not delete it. It marks it as in flight (SQS calls this hiding it for the visibility timeout; RabbitMQ holds it as unacknowledged on that channel). If the consumer acknowledges, the message is deleted. If the consumer crashes, disconnects or the timeout runs out, the message becomes available again. Set the timeout longer than the slowest normal processing time, and have long jobs extend it while they work.

### Retries and dead-letter queues

A failing message is retried, ideally with exponential backoff, so a short outage downstream doesn't burn through attempts in a second. After a maximum number of attempts (often 3 to 10), it moves to a **dead-letter queue** (DLQ). The DLQ keeps poison messages from blocking the main queue, and gives you somewhere to inspect and replay them once the bug is fixed. Always alert on DLQ depth: an unwatched DLQ is silent data loss.

### Ordering

A single queue with a single consumer is ordered. As soon as you add parallel consumers, retries or redelivery, global order is gone: message 2 can finish before message 1, and a retried message 1 can arrive after message 3. Options:

- Accept no ordering and make operations commutative or versioned (store `updated_at` and ignore older updates).
- Order per key: SQS FIFO message groups, Kafka partitions by key, or consistent hashing of a key to a single consumer. All messages for one order or user stay in sequence; different keys run in parallel.
- Global order across everything needs a single partition and a single consumer, which caps throughput. Avoid it.

### Back pressure

If producers outrun consumers for long enough, the backlog grows without limit. Watch **queue depth** and **age of the oldest message** (consumer lag). Respond by scaling consumers on lag, slowing producers (rate limits, 429 or 503 responses upstream), or shedding low-priority work. See backpressure and load shedding.

## 4. Architecture diagram

An order service publishes one event; each downstream service has its own queue, workers, retry policy and DLQ.

```mermaid
flowchart TB
    API[Order API]:::svc --> DB[(Orders DB)]:::db
    API --> T[Topic: order events]:::queue
    T --> Q1[Email queue]:::queue
    T --> Q2[Inventory queue]:::queue
    T --> Q3[Analytics queue]:::queue
    Q1 --> W1[Email workers x3]:::svc
    Q2 --> W2[Inventory workers x5]:::svc
    Q3 --> W3[Analytics loader]:::svc
    Q1 -.after 5 failures.-> D1[Email DLQ]:::bad
    Q2 -.after 5 failures.-> D2[Inventory DLQ]:::bad
    W2 --> IDB[(Inventory DB)]:::db
    W3 --> DW[(Warehouse)]:::db
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

A subtle trap sits at the top of this diagram: the API writes to its database **and** publishes to the topic. If it crashes between the two, the order exists but no event is sent (or the reverse). The fix is the **transactional outbox**: write the event to an outbox table in the same database transaction as the order, and have a separate relay (or change data capture) publish from the outbox. That pattern is covered in microservice patterns.

## 5. Workflow

### Happy path: sign-up with a welcome email

```mermaid
sequenceDiagram
    participant U as User
    participant A as Sign-up API
    participant Q as Email queue
    participant W as Email worker
    participant P as Email provider
    U->>A: POST /signup
    A->>A: create user in DB
    A->>Q: send WelcomeEmail with user id and message id
    A-->>U: 201 Created in 80 ms
    W->>Q: receive (long poll)
    Q-->>W: WelcomeEmail, hidden for 60 s
    W->>P: send email with idempotency key = message id
    P-->>W: 202 Accepted
    W->>Q: delete (ack)
```

### Failure path: the provider is down

1. The worker's call to the provider times out. The worker does not ack.
2. After the visibility timeout, the message reappears, and the next attempt waits longer (1 s, 10 s, 1 min, 10 min).
3. If the provider recovers within the retry window, the email goes out late but it does go out, and the user's sign-up was never affected.
4. If all attempts fail, the message moves to the DLQ and an alert fires. Once the provider is back, an engineer replays the DLQ.
5. Because the worker passes the message id as an idempotency key to the provider, a retry after a lost response does not send two emails.

<!-- anim: mq-ack -->

## 6. Animation and simulator

The stepper at the top contrasts a work queue (each job to one worker) with pub/sub (each event to every subscriber). The stepper above shows what happens when a worker crashes before its ack, and how a poison message ends up in the DLQ.

The simulator below shows why a queue is a buffer and not a cure. Try this:

1. Set the producer rate below consumer capacity and press "Traffic spike". The backlog rises, then drains after the spike ends.
2. Tick "Downstream database slows". Capacity drops below the arrival rate and the backlog grows without stopping. The wait for a new message climbs from milliseconds to minutes.
3. Tick "Autoscale consumers on lag" and watch consumers added until the queue drains.

<!-- anim: queue-lag -->

## 7. Variants and trade-offs

### Choosing a broker

| Broker | Model | Strengths | Watch out for |
| --- | --- | --- | --- |
| Amazon SQS | Managed queue | No servers to run, scales without limits, DLQ and delays built in | Standard queues may duplicate and reorder; FIFO queues have lower throughput per group |
| RabbitMQ | Queue with routing exchanges | Flexible routing, priorities, per-message acks, low latency | Throughput per queue is limited; long backlogs hurt performance |
| Kafka | Partitioned log | Very high throughput, replay, many consumer groups, ordering per key | More to operate; per-message retries and delays need extra design |
| Google Pub/Sub, Azure Service Bus | Managed pub/sub | Global, managed, push or pull delivery | Vendor-specific features and limits |
| Redis lists or streams | In-memory | Simple, very fast, fine for light workloads | Durability depends on Redis persistence settings |

### Push vs pull

| | Push (broker sends to consumer) | Pull (consumer asks for messages) |
| --- | --- | --- |
| Latency | Lowest | Low with long polling |
| Flow control | Broker must limit with prefetch counts | Consumer takes only what it can handle |
| Used by | RabbitMQ (with prefetch), Pub/Sub push to an HTTP endpoint | SQS, Kafka |

### Sync call vs queue

| Use a direct call when | Use a queue when |
| --- | --- |
| The user needs the answer now (checking a password, reading a profile) | The user does not need to wait for the result (emails, thumbnails, analytics) |
| The work is quick and the callee is reliable | The work is slow, bursty or the callee is flaky |
| You need a simple request-response flow | Several services react to the same event |

## 8. Numbers to remember

| Item | Rough value |
| --- | --- |
| SQS message size limit | 256 KB (larger via an S3 pointer) |
| SQS retention | 4 days by default, up to 14 days |
| RabbitMQ throughput | Tens of thousands of messages per second per node |
| Kafka throughput | Hundreds of MB per second per broker; millions of messages per second per cluster |
| Added latency of a queue hop | A few ms (RabbitMQ, Kafka) to tens of ms (SQS) |
| Retry schedule | 3 to 10 attempts with exponential backoff and jitter |
| Capacity rule | Consumers needed = arrival rate × time per message, plus headroom |

Example: 2,000 messages per second, 50 ms each, means 2,000 × 0.05 = 100 busy consumer threads at minimum. Plan for about 130 to cover spikes and slow periods.

## 9. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Consumer not idempotent | Redelivery after a crash duplicates side effects (double charge, two emails) | Dedup by message id; idempotency keys to downstream APIs |
| Visibility timeout too short | A slow but healthy job is redelivered to a second worker while the first is still running | Timeout above p99 processing time; extend it during long jobs |
| Poison message | One bad message is retried forever and blocks or slows the queue | Max attempts and a DLQ; alert on DLQ depth |
| Unbounded backlog | Arrival rate stays above capacity; lag grows to hours; messages expire | Autoscale on lag, throttle producers, shed low-priority work |
| Lost events from dual write | DB write succeeds but publish fails (or the reverse) | Transactional outbox or change data capture |
| Retry storm | Everyone retries immediately when a dependency recovers, knocking it over again | Exponential backoff with jitter, retry budgets, circuit breakers |
| Ordering assumption broken | "Delete" processed before "create" | Order per key, or version checks in the consumer |

## 10. Used in practice

- **Amazon:** SQS and SNS are the glue between many internal services; the "fan out SNS to several SQS queues" pattern is the standard way to give each subscriber its own buffer.
- **Slack:** runs a job queue for work that should not block the user (link unfurls, notifications), and wrote publicly about redesigning it after Redis-based queues became a bottleneck.
- **Uber, LinkedIn, Netflix:** Kafka as a central event backbone between hundreds of services.
- **Celery, Sidekiq, BullMQ:** background job frameworks on top of RabbitMQ or Redis used by countless web apps.

## 11. In the interview

**When to bring it up:** whenever work can happen after the response (notifications, media processing, analytics), several services must react to one event, the load is bursty, or a downstream service is slow or unreliable.

**30-second explanation:** "Placing an order writes to the orders database and an outbox table in one transaction. A relay publishes `OrderPlaced` to a topic, and email, inventory and analytics each have their own queue on it. Delivery is at least once, so each consumer deduplicates by event id. Failures retry with backoff and go to a DLQ after five attempts, with an alert. We scale consumers on queue lag."

**Follow-ups interviewers ask:**

- What if the consumer crashes halfway? (Message reappears after the timeout; idempotent processing makes the retry safe.)
- How do you keep order? (Per key, via partitions or FIFO message groups; never global.)
- Queue or Kafka? (Queue for tasks with per-message retries; Kafka for event streams with replay and many readers.)
- What happens when the queue grows faster than consumers? (Autoscale on lag; then back pressure to producers; shed work by priority.)

## 12. Practice

<details><summary>Q1. A video upload service resizes each upload into 5 formats, which takes about 40 seconds per video. Uploads peak at 50 per second. Sketch the queue design and size the workers.</summary>

The upload API stores the original in object storage, writes a row with status "processing", and sends a message with the video id to a transcode queue. Workers pull from the queue; each job takes 40 seconds, so at 50 per second you need 50 × 40 = 2,000 concurrent jobs at peak. That is far more than at average, so autoscale workers on queue age and accept some delay at peak rather than paying for 2,000 slots all day. Set the visibility timeout above the slowest job (say 5 minutes) or extend it as the job progresses. Make each output write idempotent (deterministic file names, overwrite is fine). Failed videos go to a DLQ after 3 attempts and the row is marked "failed" so the user can be told. Optionally split into 5 messages, one per format, so they run in parallel and retry separately.

</details>

<details><summary>Q2. Your consumers process messages from SQS and update a user's balance. You see occasional double updates. Why, and how do you fix it?</summary>

SQS standard queues deliver at least once, and can deliver the same message twice even without crashes. A consumer that times out before deleting also causes redelivery. Fix it by making the update idempotent: insert the message id into a processed-messages table with a unique key in the same database transaction as the balance update, and skip if the insert fails. Or apply updates as "set balance to X at version N" with a version check, instead of "add 10". A FIFO queue with deduplication helps within a 5-minute window, but consumer-side idempotency is still the reliable fix.

</details>

<details><summary>Q3. Why is "the database write succeeded, then we published the event" not safe, and what do you do instead?</summary>

The two writes go to different systems and are not atomic. If the process crashes after the database commit but before publishing, the event is lost and downstream services never hear about the order. If you publish first and the database write fails, they hear about an order that doesn't exist. Use a transactional outbox: write the event into an outbox table in the same transaction as the order. A relay process (or change data capture from the database log) reads the outbox and publishes, retrying until it succeeds. Delivery is then at least once, so consumers deduplicate.

</details>

## 13. Related

- Concepts: [Kafka architecture](kafka.md), [Idempotency and exactly-once](idempotency.md), [Event sourcing and CQRS](event-sourcing-cqrs.md), [Stream processing](stream-processing.md), backpressure, circuit breaker, distributed transactions
- Problems: notification system, video processing pipeline, web crawler, payment system, news feed

## References

- AWS documentation, "Amazon SQS visibility timeout". https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html
- AWS documentation, "Using dead-letter queues in Amazon SQS". https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html
- RabbitMQ documentation, "Consumer Acknowledgements and Publisher Confirms". https://www.rabbitmq.com/docs/confirms
- Hohpe and Woolf, "Enterprise Integration Patterns", Addison-Wesley, 2003. https://www.enterpriseintegrationpatterns.com/
- Kleppmann, "Designing Data-Intensive Applications", O'Reilly, 2017, chapter 11.
