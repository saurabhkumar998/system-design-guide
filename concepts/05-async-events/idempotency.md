# Idempotency and exactly-once

> Module 5: Async and events · Depth: deep dive · Used in: payment system, digital wallet, order processing, notification system, ticket booking, any consumer of a queue

**In one line:** in a distributed system messages and requests will be repeated, so make every operation safe to apply twice; "exactly once" in practice means at-least-once delivery plus idempotent processing.

<!-- anim: idempotent-retry -->

## 1. The problem it solves

A client sends "pay 500" and the connection drops before the reply arrives. Did the payment happen? The client cannot know. If it gives up, a real payment may be missing; if it retries, the payment may happen twice. The same uncertainty appears everywhere: a queue redelivers a message after a worker crashed before its ack; a Kafka consumer reprocesses records after a rebalance; a load balancer retries a timed-out request; a user double-clicks "Buy".

There is no way to make a network deliver a message exactly once. The famous Two Generals problem shows that two sides can never be sure they agree when messages can be lost. What you can do is make the **effect** happen once even when the **delivery** happens more than once.

## 2. Intuition

A lift call button is idempotent: pressing it five times calls one lift. A "add 1 to the counter" button is not: five presses add five. Idempotency means designing operations like the lift button. When a postal service can't confirm delivery, it sends the letter again; the recipient, seeing the same reference number on a letter already handled, simply files it. The reference number is the idempotency key.

## 3. How it works

### Naturally idempotent operations

| Operation | Idempotent? | Why |
| --- | --- | --- |
| `GET /orders/9` | Yes | Reads change nothing |
| `PUT /users/7 {name: "Ana"}` | Yes | Setting a value twice leaves the same value |
| `DELETE /carts/3` | Yes (effect) | Second delete finds nothing to delete; return 204 or 404 consistently |
| `UPDATE balance = 320 WHERE version = 12` | Yes | Second run finds version 13 and changes nothing |
| `POST /payments {amount: 500}` | No | Each call creates a new payment |
| `UPDATE balance = balance - 50` | No | Each run subtracts again |
| `INCR likes:9` | No | Each run adds one |

The design goal is to turn the "no" rows into "yes" rows.

### Technique 1: idempotency keys (for APIs)

1. The client generates a unique key per logical operation (a UUID), sends it in a header such as `Idempotency-Key`, and reuses the same key on every retry of that operation.
2. The server, in the **same transaction** as the operation, inserts the key into an idempotency table with a unique constraint, plus the request fingerprint and, once done, the response.
3. On a repeat: if the key exists with a stored response, return that response without doing the work again. If it exists but is still in progress, return 409 or ask the client to retry later. If the same key arrives with a different request body, reject it.
4. Expire keys after a period longer than any client would retry (24 hours to a few days).

### Technique 2: dedup by message id (for consumers)

Each message carries a unique id set by the producer. The consumer records processed ids **atomically with the effect**: insert into `processed_messages(id)` with a unique key and apply the change in one database transaction. A duplicate fails the insert, so the whole transaction rolls back and the consumer acknowledges and moves on. If the effect is in a different system from the dedup store, you are back to two writes that are not atomic; avoid that by keeping them together, or by passing the id on as an idempotency key to the other system.

### Technique 3: make the operation itself idempotent

- **Upserts with a natural key:** `INSERT … ON CONFLICT (order_id) DO NOTHING`.
- **Set, don't add:** write absolute values with a version (`set balance to 320 at version 13`) instead of deltas.
- **Conditional writes:** compare-and-set on a version or `updated_at`; ignore older updates. This also fixes out-of-order delivery.
- **Deterministic ids:** derive the output id from the input (`thumbnail-{video_id}-{size}`), so a rerun overwrites the same object.

### Where "exactly once" is real

| Scope | Mechanism | Holds as long as |
| --- | --- | --- |
| Producer to Kafka | Idempotent producer (producer id plus sequence numbers) | The producer session lasts |
| Kafka to Kafka (read, process, write) | Kafka transactions: output records and consumer offsets commit atomically | Everything stays in Kafka and readers use `read_committed` |
| Stream job with checkpoints | Flink checkpoints plus a transactional or idempotent sink | The sink supports transactions or upserts |
| Anything touching an external system | Idempotency keys or dedup in the external system | The external system honours the key |

So "exactly-once processing" means: delivery may repeat, but the observable effect happens once. Always say which boundary the guarantee covers.

## 4. Architecture diagram

A payment API with idempotency keys, an outbox for events, and an idempotent consumer:

```mermaid
flowchart TB
    APP[Mobile app<br/>generates key per payment]:::client -->|POST /payments with Idempotency-Key| API[Payments API]:::svc
    API --> TX{{One DB transaction}}:::edge
    TX --> IK[(idempotency_keys<br/>unique key, response)]:::db
    TX --> PAY[(payments)]:::db
    TX --> OB[(outbox)]:::db
    OB --> RELAY[Outbox relay]:::svc --> K[Kafka: payment events]:::queue
    K --> LED[Ledger consumer]:::svc
    LED --> TX2{{One DB transaction}}:::edge
    TX2 --> PM[(processed_messages<br/>unique event id)]:::db
    TX2 --> LEDG[(ledger entries)]:::db
    API -->|key = payment id| PSP[Card processor<br/>honours idempotency keys]:::edge
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 5. Workflow

### Happy path and a retry with the same key

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Payments API
    participant D as Database
    C->>A: POST /payments, key k-81, amount 500
    A->>D: BEGIN, insert key k-81 status started
    A->>D: insert payment p-5 amount 500
    A->>D: store response 201 p-5 for k-81, COMMIT
    A--xC: 201 lost on the network
    C->>A: retry POST /payments, key k-81, amount 500
    A->>D: insert key k-81
    D-->>A: duplicate key, stored response 201 p-5
    A-->>C: 201 p-5, same as the first time
```

### Failure paths to handle

1. **Crash before commit:** the transaction rolls back, the key is not stored, and the retry runs the operation fresh. Correct.
2. **Two retries at the same moment:** both try to insert the key; the unique constraint lets one win. The other sees "in progress" and gets 409, and retries later.
3. **Same key, different body:** a client bug. Compare a hash of the request and reject with 422 rather than return a response for a different request.
4. **Key expired:** a retry after the expiry is treated as new. Choose the expiry longer than the client's retry window.

<!-- anim: exactly-once -->

## 6. Animation and simulator

The stepper at the top shows an API retry after a timeout, with and without an idempotency key. The stepper above shows the consumer side: committing the offset after processing gives duplicates on a crash, and recording the message id in the same transaction as the effect makes the duplicate harmless.

## 7. Variants and trade-offs

| Approach | Pros | Cons |
| --- | --- | --- |
| Idempotency key table | Works for any operation; can return the original response | Extra write per request; table needs expiry |
| Dedup by message id | Simple for consumers | Dedup store must be in the same transaction as the effect |
| Upsert or conditional write | No extra table | Only works when the operation can be expressed that way |
| Bloom filter or cache for dedup | Very cheap check for "probably seen" | False positives drop real messages unless backed by an exact check |
| Broker dedup (SQS FIFO, Kafka idempotent producer) | No application code | Limited window or scope; consumer side still needs care |

Where to store keys: in the same database as the effect (best, atomic), or in Redis with `SET key NX EX` (fast, but not atomic with a database write, so only safe when the effect itself is idempotent or Redis holds the result).

## 8. Numbers to remember

| Item | Rough value |
| --- | --- |
| Idempotency key retention | 24 hours (common payments API practice) to 7 days |
| SQS FIFO dedup window | 5 minutes |
| Kafka idempotent producer | Default on in recent versions; dedups retries within a producer session |
| Dedup table size | Keys per day × retention; 10 million per day × 7 days = 70 million rows, small with an index on the key |

## 9. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Dedup check and effect in separate transactions | Crash between them: either duplicate or lost effect | Same transaction, or make the effect idempotent itself |
| Key generated on the server | Each retry gets a new key, so no protection | Client generates the key before the first attempt and reuses it |
| Check-then-act without a unique constraint | Two concurrent duplicates both pass the check | Unique constraint or atomic insert |
| Downstream call not idempotent | Your side dedups, but the card processor charges twice | Pass an idempotency key to every downstream API that supports one |
| Out-of-order duplicates | An old retry overwrites a newer value | Version checks: ignore writes with an older version |

## 10. Used in practice

- **Stripe:** every POST accepts an `Idempotency-Key` header; responses are stored and replayed for repeated keys for at least 24 hours.
- **AWS APIs:** many take a `ClientToken` so retries of "create instance" don't create two.
- **Kafka:** idempotent producers and transactions for exactly-once within Kafka and Kafka Streams.
- **Payments and ledgers:** double-entry ledgers with unique transaction ids, so a replayed event cannot post twice.

## 11. In the interview

**When to bring it up:** any time there is a retry, a queue, money, or an external call. Say "delivery is at least once, so processing is idempotent" and then say how: which key, stored where, in which transaction.

**30-second explanation:** "Clients send an idempotency key with each payment. The API inserts the key and the payment in one transaction with a unique constraint, and on a repeat it returns the stored response. Events go out through an outbox, so they're delivered at least once; the ledger consumer inserts the event id into a processed table in the same transaction as the ledger entry, so a redelivery is a no-op. We pass the payment id as the idempotency key to the card processor too."

**Follow-ups interviewers ask:**

- Is exactly-once delivery possible? (No, not over an unreliable network; exactly-once effect is, with idempotency.)
- Where is the key generated? (On the client, before the first attempt.)
- What if two retries arrive together? (The unique constraint lets one through; the other waits or gets 409.)
- How long do you keep keys? (Longer than the longest retry window; then expire them.)

## 12. Practice

<details><summary>Q1. A consumer reads "add 10 points to user 7" events from Kafka and updates a points table. After a rebalance, some users have extra points. Fix it two different ways.</summary>

Way 1, dedup: give each event a unique id, and in one transaction insert the id into `processed_events` (unique) and run the update. A replayed event fails the insert and is skipped. Way 2, change the operation: instead of "add 10", store each award as a row in an `awards` table keyed by event id (`INSERT … ON CONFLICT DO NOTHING`) and compute the total as a sum, or maintain it in the same transaction. Either way, the second processing of the same event has no effect.

</details>

<details><summary>Q2. A user double-taps "Place order" and two requests arrive 50 ms apart. Walk through what your API does.</summary>

The app generates one idempotency key when the checkout screen opens (or when the button is first pressed) and sends it with both requests. The first request inserts the key with status "in progress" and starts creating the order. The second request tries to insert the same key, hits the unique constraint, sees "in progress", and returns 409 (or waits briefly and returns the stored result once ready). Only one order is created. The app should also disable the button after the first tap, but the server must not rely on that.

</details>

<details><summary>Q3. Your service calls an email provider that has no idempotency support. How do you avoid sending duplicate emails when your queue redelivers?</summary>

You cannot fully guarantee it, because the send and your record of the send cannot be atomic. Reduce the window: before sending, check a `sent_emails` table for the message id; after the provider accepts, insert the id. A crash after the provider accepts but before the insert still produces a duplicate, which is usually acceptable for email. If it is not, choose a provider that supports idempotency keys, or include a deterministic message id header so mail systems can drop duplicates. Say clearly in the interview which side of the trade-off you chose: at-least-once (possible duplicate) is usually better than at-most-once (possible missing email).

</details>

## 13. Related

- Concepts: [API design](../01-foundations/api-design.md), [Message queue fundamentals](message-queues.md), [Kafka](kafka.md), [Event sourcing and CQRS](event-sourcing-cqrs.md), distributed transactions, microservice patterns (outbox), circuit breaker and retries
- Problems: payment system, digital wallet, ticket booking, notification system, order processing

## References

- Stripe documentation, "Idempotent requests". https://docs.stripe.com/api/idempotent_requests
- Brandur Leach, "Implementing Stripe-like Idempotency Keys in Postgres", 2017. https://brandur.org/idempotency-keys
- AWS Builders' Library, "Making retries safe with idempotent APIs". https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/
- Confluent blog, "Exactly-Once Semantics Are Possible: Here's How Kafka Does It". https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/
- IETF draft, "The Idempotency-Key HTTP Header Field". https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/
