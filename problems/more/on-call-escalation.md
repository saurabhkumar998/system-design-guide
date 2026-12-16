# Design an on-call paging and escalation system

> Tier: More problems · Difficulty: medium · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md), [multi-region](../../concepts/08-specialised/multi-region.md), [consensus](../../concepts/03-distributing-data/consensus.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** turn alerts from monitoring into incidents, page the right on-call person by push, SMS and voice, and escalate step by step until someone acknowledges, with the system itself more reliable than anything it watches.

<!-- anim: oc-escalate -->

## 1. Clarify requirements

**Functional**

- Ingest alerts from many monitoring tools (webhooks, email, API).
- Group duplicates into one incident; route by service to an escalation policy.
- Schedules: rotations, overrides, follow-the-sun across time zones.
- Notify by push, SMS, voice, email; acknowledge and resolve from any channel.
- Escalation steps with timeouts; repeat if exhausted.

**Non-functional**

- 99.99% availability or better; paging must work during large cloud outages.
- Page within 30 seconds of an alert.
- Never lose an incident or skip an escalation step; never page twice for one step.

**Out of scope:** status pages, postmortem tooling, chat integrations in depth.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Customers | 20K organisations | Many small policies |
| Alerts | 5K per second at peak (alert storms) | Dedupe and grouping cut this to hundreds of incidents |
| Notifications | Tens per second normally, thousands in storms | Rate limiting per person and channel |
| Timers | One per open escalation step | Millions of pending timers worst case |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/alerts  {routing_key, fingerprint, severity, summary, details}      -> {incident_id}
POST /v1/incidents/{id}/ack | /resolve | /reassign
PUT  /v1/schedules/{id}  {rotations, overrides, time_zone}
PUT  /v1/policies/{id}   {steps: [{targets, timeout_minutes}], repeat: 2}
Inbound: SMS reply "ACK 812", voice keypress, push action
```

## 4. Data model

```mermaid
erDiagram
    INCIDENT {
        string incident_id PK
        string service_id
        string fingerprint
        string state "triggered, acknowledged, resolved"
        int current_step
        int policy_version
    }
    POLICY {
        string policy_id PK
        int version PK
        string steps
    }
    SCHEDULE {
        string schedule_id PK
        string rotations
        string overrides
        string time_zone
    }
    TIMER {
        string timer_id PK
        string incident_id FK
        int step
        timestamp fire_at
        string lease_owner
    }
    NOTIFICATION {
        string notification_id PK
        string incident_id FK
        string user_id
        string channel
        string status
    }
    INCIDENT ||--o{ TIMER : schedules
    INCIDENT ||--o{ NOTIFICATION : sends
    POLICY ||--o{ INCIDENT : drives
```

## 5. High-level design

```mermaid
flowchart TB
    M[Monitoring tools]:::client --> IN[Alert intake, multi-region]:::edge --> Q[[Alert queue]]:::queue
    Q --> GR[Grouping and routing]:::svc --> IDB[(Incidents DB, replicated across regions)]:::db
    GR --> EE[Escalation engine]:::svc
    EE --> SCH[On-call resolver: schedules]:::svc
    EE --> TM[(Durable timer store)]:::db
    TM --> EE
    EE --> NQ[[Notification queue]]:::queue --> NS[Notifiers with multiple providers]:::svc --> CH[Push, SMS, voice, email]:::edge
    CH --> ACK[Ack handlers]:::svc --> IDB
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: oc-flow -->

### Escalating one step

```mermaid
sequenceDiagram
    participant T as Timer store
    participant E as Escalation engine
    participant D as Incidents DB
    participant N as Notifiers
    T->>E: timer for incident 812 step 2 is due
    E->>D: read incident state
    D-->>E: still triggered
    E->>D: conditional update step 1 to step 2
    E->>N: notify secondary with idempotency key
    E->>T: schedule step 3 timer
```

1. Intake accepts alerts in several regions and queues them durably before replying.
2. Grouping uses fingerprints and time windows so one failing service makes one incident, not thousands.
3. The escalation engine resolves who is on call now and sends notifications for step 1, then schedules the step 2 timer.
4. When a timer fires, the engine re-reads the incident; if still unacknowledged, it advances the step with a conditional update (so two workers cannot both advance) and notifies.
5. Acks from any channel update the incident; later timers see the new state and do nothing.
6. Failure path: if an SMS provider fails, notifiers retry with another provider; if a region fails, the other region's engines take over timers from the replicated store.

## 6. Deep dives

### Deep dive 1: durable timers

- Timers stored in a database with fire time; workers poll due timers with leases (claim, process, delete).
- Processing is idempotent: the conditional state update and notification idempotency keys stop double pages.
- Shard timers by incident id for scale.

<!-- anim: redis-lock -->

### Deep dive 2: grouping and storms

- Fingerprint plus time window groups repeats; flapping alerts are suppressed with hysteresis.
- Global rate limits per person and channel during storms; summarise ("37 more alerts on checkout") instead of 37 pages.

<!-- anim: shed-sim -->

### Deep dive 3: being more reliable than what you watch

- Run in multiple regions and clouds; no dependency on the customer's infrastructure.
- Several providers per channel; health checks and automatic failover.
- Synthetic tests page test devices end to end every minute.

<!-- anim: mr-failover -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App with cron]:::svc --> D1[(One DB)]:::db
    end
    subgraph X100[100x]
      I2[Intake in many regions]:::edge --> Q2[[Queues]]:::queue --> E2[Engines]:::svc --> T2[(Sharded timer store)]:::db
      E2 --> N2[Notifiers, many providers]:::svc
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Alert storms | Big outage | Grouping, suppression, rate limits |
| Lost timers | Process restarts | Durable timer store with leases |
| Provider outage | SMS vendor down | Multiple providers, failover |
| Region outage | Cloud incident | Active-active intake, replicated state |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Durable timers in a DB | In-memory scheduler | Survives restarts |
| Strong consistency for incident state | Eventual | No double escalation, clear ack |
| Multi-provider notifications | One vendor | Paging must not depend on one company |

## 9. Senior signals

- Treats escalation as a durable, idempotent state machine.
- Handles alert storms with grouping and rate limits.
- Designs for higher availability than the systems being monitored.
- Resolves schedules with time zones and overrides.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify channels, policies, reliability goal |
| 5 to 10 | Estimate alerts and storms |
| 10 to 15 | API and data |
| 15 to 25 | Intake, grouping, incident creation |
| 25 to 35 | Escalation engine and timers |
| 35 to 45 | Notifications, failover, trade-offs |

**Common mistakes:** cron jobs with in-memory timers; paging once per alert in a storm; single SMS provider; no idempotency on notifications.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Send a page | Plus escalation | Plus schedules, channels, reliability goal |
| Grouping | None | Dedupe | Fingerprints, windows, storm summaries |
| Escalation | Cron | Timers | Durable timers, conditional state, idempotency |
| Schedules | Static | Rotations | Rotations, overrides, time zones |
| Notifications | One channel | Several | Several providers with failover, ack from any |
| Reliability | One region | Replicas | Multi-region, synthetic tests |
| Scale | Ignored | Queue | Sharded timers, rate limits |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)
- [Consensus](../../concepts/03-distributing-data/consensus.md)
- [Observability](../../concepts/08-specialised/observability.md)
