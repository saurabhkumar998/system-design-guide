# Design a notification system

> Tier: Arch 25 · Difficulty: medium · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md), [circuit breaker and retries](../../concepts/06-transactions-resilience/circuit-breaker.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [real-time delivery](../../concepts/08-specialised/realtime-delivery.md)

**In one line:** let any service send a user a push notification, SMS, email or in-app message, respecting their preferences, never sending duplicates, getting urgent messages out in seconds even while a marketing blast of millions is in flight.

<!-- anim: notif-flow -->

## 1. Clarify requirements

**Functional**

- Channels: mobile push (iOS via APNs, Android via FCM), SMS, email, in-app inbox.
- Triggers: transactional events from other services (order shipped, OTP, payment failed) and scheduled campaigns (marketing to millions).
- Templates with variables and translations.
- User preferences: opt-in per channel and category, quiet hours, unsubscribe.
- Track status: queued, sent, delivered, opened, failed.

**Non-functional**

- Transactional and security messages (OTP) delivered in under a few seconds at p99.
- At-least-once delivery attempt, with no duplicate notifications to the user.
- Scale: 1 billion notifications a day, campaigns up to 50 million recipients.
- Provider failures must not stall the whole system.

**Out of scope:** building our own SMS or email delivery network, campaign authoring UI.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Average rate | 1B / 86,400 | About 11,600 per second |
| Peak | Campaigns at 5× | About 60,000 per second |
| Channel mix | 60% push, 30% email, 10% SMS | Push about 36k/s at peak |
| Notification log | 1B × 500 B × 90 days | About 45 TB |
| Campaign of 50M at 20k/s provider limit | 50M / 20k | About 42 minutes |

Conclusions: queues are essential to absorb campaigns; provider rate limits, not our servers, are the real throughput ceiling; urgent traffic needs its own lane.

## 3. API design

```http
POST /v1/notifications
Idempotency-Key: evt-91
{ "user_id": "u_7",
  "template": "order_shipped",
  "category": "transactional",       # or security, marketing
  "data": { "order_id": "o_55", "eta": "Friday" },
  "channels": ["push", "email"],     # optional, defaults from template
  "ttl_seconds": 86400 }
202 Accepted  { "notification_id": "n_123" }

POST /v1/campaigns  { "template": "diwali_sale", "segment_id": "seg_12", "send_at": "…" }
GET  /v1/users/{id}/notifications?cursor=…     # in-app inbox
PUT  /v1/users/{id}/preferences  { "marketing": { "email": false } }
POST /v1/providers/callbacks/{provider}         # delivery receipts
```

## 4. Data model

```mermaid
erDiagram
    USER_PREFERENCES {
        string user_id PK
        json channels "per category opt-in"
        string timezone
        string quiet_hours
        string locale
    }
    DEVICE {
        string device_token PK
        string user_id
        string platform "ios, android, web"
        timestamp last_seen
    }
    NOTIFICATION {
        string notification_id PK
        string user_id "partition key"
        string idempotency_key "unique per producer"
        string template
        string category
        timestamp created_at
    }
    DELIVERY {
        string notification_id PK
        string channel PK
        string status "queued, sent, delivered, failed"
        string provider_message_id
        int attempts
    }
    TEMPLATE {
        string name PK
        string locale PK
        text body
    }
    USER_PREFERENCES ||--o{ DEVICE : has
    NOTIFICATION ||--o{ DELIVERY : "one per channel"
```

Preferences and devices are read on every send, so they sit in a cache in front of a key-value store. The notification log is write-heavy and partitioned by user id (Cassandra or DynamoDB), which also serves the in-app inbox.

## 5. High-level design

```mermaid
flowchart TB
    P1[Order, payment, auth services]:::svc -->|API or events| NS[Notification service<br/>validate, dedup, prefs, render]:::svc
    CM[Campaign service]:::svc -->|segment in batches| NS
    NS --> PC[(Preferences and devices<br/>cache + KV)]:::cache
    NS --> LOG[(Notification log<br/>partitioned by user)]:::db
    NS --> QH[High priority queues<br/>OTP, security]:::queue
    NS --> QN[Normal queues<br/>transactional]:::queue
    NS --> QL[Bulk queues<br/>marketing]:::queue
    QH --> W[Channel workers<br/>push, SMS, email]:::svc
    QN --> W
    QL --> W
    W --> PR[APNs, FCM, SMS and email providers]:::edge
    PR -.delivery callbacks.-> CB[Callback handler]:::svc --> LOG
    W -.failed after retries.-> DLQ[Dead-letter queues]:::bad
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

### Send path

```mermaid
sequenceDiagram
    participant P as Producer
    participant N as Notification service
    participant C as Prefs cache
    participant Q as Push queue (normal)
    participant W as Push worker
    participant A as APNs
    P->>N: POST /notifications, key evt-91
    N->>N: dedup evt-91 (insert unique key)
    N->>C: prefs and devices for u_7
    C-->>N: push on, 2 devices, locale hi
    N->>N: render template, check caps and quiet hours
    N->>Q: 2 push jobs (one per device)
    N-->>P: 202 n_123
    W->>Q: pull
    W->>A: send to device token
    A-->>W: 200 apns-id
    W->>W: mark sent, ack job
```

1. The producer calls with an idempotency key; the service inserts it with a unique constraint, so a retried call does nothing new.
2. It loads preferences and devices (cache hit almost always), filters channels the user has turned off, applies frequency caps and quiet hours (delaying non-urgent messages until morning in the user's time zone).
3. It renders the template in the user's language and enqueues one job per channel and device on the queue for that priority.
4. Workers pull at the provider's allowed rate, send, record the result and acknowledge.
5. Failure path: provider errors retry with backoff; repeated failure trips a circuit breaker; security messages fail over to a second provider; jobs past their TTL go to a dead-letter queue instead of arriving uselessly late.

## 6. Deep dives

### Deep dive 1: urgent messages during a blast

<!-- anim: notif-priority -->

If OTPs and a 5 million-user marketing campaign share a queue, each OTP waits behind the whole backlog and expires. Fixes, in order of importance:

- Separate queues (or topics) per priority, with workers reserved for the high-priority ones.
- Separate provider accounts or sender ids for transactional and marketing traffic, so the provider's own rate limits don't mix them.
- Campaigns are throttled to a configured rate and spread over time, not dumped at once.
- Each job carries a TTL; expired OTPs are dropped, never delivered late.

### Deep dive 2: no duplicates, no losses

- **Producer side:** idempotency key per logical event, stored with a unique constraint (see [Idempotency](../../concepts/05-async-events/idempotency.md)).
- **Queue side:** delivery is at least once, so a worker may process a job twice after a crash. Workers record `(notification_id, channel, device)` as sent before acknowledging, and check it before sending.
- **Provider side:** APNs and FCM accept a collapse or message id; email and SMS providers often accept an idempotency key. Pass the notification id.
- **Losses:** the notification is written to the log before enqueuing, and a sweeper re-enqueues anything stuck in "queued" for too long.

### Deep dive 3: device tokens and feedback

- Tokens change when users reinstall or upgrade. Apps re-register tokens on every launch; the server updates `last_seen`.
- Providers report invalid tokens (APNs 410, FCM `UNREGISTERED`); workers delete them immediately.
- Tokens unused for months are pruned.
- Delivery and open callbacks update status and feed engagement analytics, which also decide whether to send fewer marketing messages to users who never open them.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc -->|direct call| P1[Email provider]:::edge
    end
    subgraph X100[100x]
      A2[Producers]:::svc --> N2[Notification service fleet]:::svc --> Q2[Priority queues per channel]:::queue --> W2[Worker pools per channel]:::svc --> P2[Several providers per channel]:::edge
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Synchronous provider calls | Providers are slow or down | Queues and async workers |
| Shared queue | First large campaign | Priority queues, reserved workers |
| Provider rate limits | Large campaigns | Throttling, multiple provider accounts, spreading over time |
| Preferences lookups | Tens of thousands per second | Cache with change invalidation |
| Notification log growth | Tens of TB | Partition by user, TTL old rows to cold storage |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Queue per channel and priority | One queue | Isolation: a slow channel or campaign can't delay OTPs |
| At-least-once with dedup | At-most-once | Missing an OTP or payment alert is worse than doing extra dedup work |
| TTL on jobs | Deliver no matter how late | A late OTP or "your driver is here" is useless or confusing |
| Several providers per channel | One provider | Provider outages are common |
| Render before enqueue | Render in workers | Workers stay simple; rendering once per notification |

## 9. Senior signals

- Separates transactional from marketing traffic and explains why with the queueing math.
- Treats provider rate limits and outages as first-class constraints.
- Designs idempotency end to end: producer, queue, provider.
- Handles preferences, quiet hours in the user's time zone and unsubscribe.
- Keeps token hygiene and delivery feedback in the loop.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify channels, triggers, urgency classes, preferences, scale |
| 5 to 10 | Estimate rates and campaign duration |
| 10 to 15 | API and data model |
| 15 to 25 | High-level design and the send path with failures |
| 25 to 38 | Deep dives: priority isolation, dedup, provider failover |
| 38 to 45 | Scaling, trade-offs, analytics |

**Common mistakes:** calling providers synchronously from the producer; one queue for everything; no idempotency; ignoring user preferences and time zones.

## 11. Self-scoring rubric

Score 0 to 2 per line. 13 or more out of 16 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Channels only | Plus preferences | Plus urgency classes, TTLs, tracking |
| Estimation | None | Rates | Rates plus campaign duration under provider limits |
| Architecture | Direct calls | Queue | Queues per channel and priority with workers |
| Idempotency | Ignored | Producer keys | Producer, worker and provider levels |
| Failure handling | Ignored | Retries | Retries, breakers, failover, DLQ, TTL |
| Preferences | Ignored | Opt-out | Per category, quiet hours, time zones |
| Devices | Ignored | Stored tokens | Token refresh and invalid-token cleanup |
| Communication | Interviewer drove | Structured | Led with numbers and trade-offs |

## 12. Concepts used

- [Message queue fundamentals](../../concepts/05-async-events/message-queues.md)
- [Idempotency and exactly-once](../../concepts/05-async-events/idempotency.md)
- [Circuit breaker, retries and bulkheads](../../concepts/06-transactions-resilience/circuit-breaker.md)
- [Backpressure and load shedding](../../concepts/06-transactions-resilience/backpressure.md)
- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md) (in-app notifications)

## References

- Apple Developer, "Sending notification requests to APNs". https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
- Firebase documentation, "FCM architectural overview". https://firebase.google.com/docs/cloud-messaging/fcm-architecture
- Uber Engineering, "Uber's Real-Time Push Platform". https://www.uber.com/blog/real-time-push-platform/
- AWS documentation, "Amazon SNS message delivery retries". https://docs.aws.amazon.com/sns/latest/dg/sns-message-delivery-retries.html
