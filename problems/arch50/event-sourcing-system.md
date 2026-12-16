# Design an event-sourced system

> Tier: Arch 50 · Difficulty: hard · Concepts: [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [Kafka](../../concepts/05-async-events/kafka.md), [idempotency](../../concepts/05-async-events/idempotency.md), [schema evolution](../../concepts/02-databases/schema-evolution.md), [write-ahead log](../../concepts/07-storage/wal.md)

**In one line:** build a platform (an event store plus projections) where every change to the business, such as "money deposited" or "order shipped", is stored as an immutable event, current state is derived from those events, and any number of read views can be built, rebuilt and audited from the history.

<!-- anim: es-flow -->

## 1. Clarify requirements

Use a concrete domain to keep it grounded: a digital wallet with accounts, deposits, withdrawals and transfers.

**Functional**

- Commands (Deposit, Withdraw, Transfer) validated against current state; accepted commands produce events.
- An event store with one ordered stream per aggregate (account) and a global ordered feed.
- Projections (read models): balances, statements, daily totals; new ones can be added and backfilled.
- Audit and time travel: state of any account at any past moment.

**Non-functional**

- 20k commands per second; 50k events per second (transfers emit several).
- No lost or reordered events within a stream; concurrent commands on one aggregate never both succeed on stale state.
- Read views up to a second behind writes (eventually consistent), with a way to read your own writes.
- Events kept forever (regulatory); system runs for years as event shapes change.

**Out of scope:** the general-purpose message broker internals (see [message broker](../arch25/message-broker.md)), full accounting rules.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Events | 50k per second × 300 B | 15 MB/s, about 1.3 TB per day |
| History | 1.3 TB × 365 × 7 years | About 3.3 PB: tier old events to object storage |
| Streams | 100M accounts | Most short; a few corporate accounts have millions of events |
| Load per command | Snapshot + up to N recent events | Bounded by snapshot frequency |
| Projection rebuild | 1 year of events at 500k per second | About 1 day: parallelise by stream |

<!-- anim: es-snapshot -->

## 3. API design

```text
# Command side
POST /v1/accounts/{id}/withdraw   {amount, command_id}   -> 202 {events: [{type, version}]} | 409 | 422
POST /v1/transfers                {from, to, amount, command_id}

# Event store
append(stream_id, events[], expected_version)   -> new_version | ConcurrencyError
read(stream_id, from_version)                   -> events
subscribe(from_global_position)                 -> ordered feed (at least once)

# Query side
GET /v1/accounts/{id}/balance?min_version=1005  -> waits briefly until the projection reaches it
GET /v1/accounts/{id}/statement?month=2026-11
```

`command_id` makes command handling idempotent; `expected_version` gives optimistic concurrency; `min_version` lets a client read its own write from an eventually consistent view.

## 4. Data model

```mermaid
erDiagram
    EVENT {
        string stream_id PK "account-7"
        bigint version PK "1, 2, 3 per stream"
        bigint global_position "total order, unique"
        string type "MoneyWithdrawn"
        int schema_version
        json data
        json metadata "command_id, causation_id, user, time"
    }
    SNAPSHOT {
        string stream_id PK
        bigint version PK
        json state
    }
    PROJECTION_CHECKPOINT {
        string projection PK
        bigint last_global_position
    }
    BALANCE_VIEW {
        string account_id PK
        bigint balance_minor
        bigint as_of_version
    }
    EVENT ||--o{ SNAPSHOT : summarised_by
```

The event table's primary key `(stream_id, version)` enforces "one event per version": two writers expecting the same version cannot both insert. Projections store their own checkpoint and each view row stores `as_of_version`, so applying an event twice is harmless.

## 5. High-level design

```mermaid
flowchart TB
    API[Command API]:::client --> CH[Command handlers<br/>load aggregate, check rules]:::svc
    CH --> SN[(Snapshots)]:::db
    CH -->|append with expected version| ES[(Event store<br/>streams + global log)]:::db
    ES --> SUB[[Subscription feed<br/>partitioned by stream]]:::queue
    SUB --> P1[Balance projector]:::svc --> V1[(Balance view)]:::cache
    SUB --> P2[Statement projector]:::svc --> V2[(Statement view)]:::db
    SUB --> PM[Process managers<br/>transfer saga]:::svc
    PM -->|new commands| CH
    SUB --> EXT[[Integration events<br/>to other services]]:::queue
    ES -.old segments.-> ARC[(Archive in object storage)]:::db
    Q[Query API]:::client --> V1
    Q --> V2
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### Command handling

```mermaid
sequenceDiagram
    participant C as Client
    participant H as Handler
    participant S as Event store
    participant P as Projector
    participant V as View
    C->>H: Withdraw 500 (command id c-9)
    H->>S: read snapshot and events after it
    S-->>H: state at version 1004
    H->>H: check rules and command id not seen
    H->>S: append MoneyWithdrawn expecting 1004
    S-->>H: version 1005
    H-->>C: accepted at version 1005
    S--)P: event 1005
    P->>V: apply if 1005 is newer than as of version
```

1. A command arrives with an id; the handler loads the aggregate from snapshot plus recent events.
2. It checks business rules and that the command wasn't already processed (command id in metadata or a dedupe table).
3. It appends the resulting events with the expected version; on conflict it reloads and retries.
4. Projectors consume the global feed in order per stream and update read models idempotently, saving checkpoints.
5. Failure path: a crashed projector resumes from its checkpoint; a bad projection is fixed by deploying new code and rebuilding the view from events; a failed multi-aggregate process (transfer) is handled by a process manager issuing compensating commands.

## 6. Deep dives

### Deep dive 1: the event store

- Requirements: append with expected version, read a stream in order, a global ordered feed, and durability.
- Options: a relational table with `(stream_id, version)` primary key plus a global sequence (simple, good to tens of thousands of writes per second per shard); a purpose-built store (EventStoreDB); Kafka alone is awkward because it has no per-stream optimistic concurrency and per-entity reads are expensive, so it is better as the distribution feed behind a store.
- Publishing reliably: the event table *is* the outbox; a relay tails it (or change data capture) into the feed.
- Sharding by stream id; the global order then becomes per-shard order, which is enough because consumers only need order per stream.

<!-- anim: outbox -->

### Deep dive 2: projections and consistency

<!-- anim: cqrs-flow -->

- Views lag writes. Handle it with read-your-writes (`min_version` wait), or by returning the new state from the command response.
- Idempotent projectors: store `as_of_version` per row or the checkpoint in the same transaction as the view update.
- Rebuilds: run the new projector into a new table from position zero, in parallel by stream, then switch reads over (blue-green for read models).
- Cross-aggregate rules (no two accounts with one email) can't be checked on one aggregate; use a reservation aggregate or a unique index in a side table.

### Deep dive 3: living with events for years

<!-- anim: es-replay -->

- Events are immutable, but their shapes change: version event schemas, write **upcasters** that convert old versions when reading, and never change the meaning of an existing type.
- Mistakes are corrected with new events (a reversal), never by editing history.
- Personal data and the right to be forgotten: store personal fields encrypted with a per-user key and delete the key (crypto-shredding), or keep personal data outside events.
- Snapshots bound load time; split very long-lived aggregates by period (account-year) if needed.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Handlers]:::svc --> E1[(Postgres events table)]:::db --> P1[Projectors polling]:::svc
    end
    subgraph X100[100x]
      A2[Handlers]:::svc --> E2[(Event store sharded by stream)]:::db
      E2 --> K2[[Feed via CDC to Kafka]]:::queue --> P2[Parallel projectors per partition]:::svc
      E2 -.archive.-> O2[(Object storage)]:::db
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Long streams | Busy aggregates | Snapshots, split by period |
| Hot aggregate | One account with huge traffic | Redesign the aggregate boundary; sub-accounts |
| Projection lag | Heavy views | Partition projectors by stream, batch writes |
| Rebuild time | Years of events | Parallel replay, archived segments read in bulk |
| Storage growth | Petabytes | Tiered storage, compression |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Events as source of truth | Current-state tables with an audit log | Full history, new views anytime, natural audit |
| Optimistic concurrency per stream | Locks | No lock management; conflicts are rare per aggregate |
| Eventually consistent views | Synchronous view updates | Write path stays fast and independent of views |
| Event store + feed | Kafka as the only store | Per-stream reads and version checks |
| Upcasting | Rewriting old events | History stays immutable |

## 9. Senior signals

- Explains when event sourcing is worth it and when it is overkill.
- Uses expected-version appends and idempotent commands and projections.
- Handles read-your-writes over eventually consistent views.
- Plans schema evolution, corrections and data deletion.
- Bounds load time with snapshots and rebuilds views safely.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify domain, guarantees, why event sourcing |
| 5 to 10 | Estimate events, history, stream lengths |
| 10 to 15 | API and event model |
| 15 to 25 | Command path, event store, concurrency |
| 25 to 33 | Projections, consistency, rebuilds |
| 33 to 40 | Process managers for multi-aggregate flows |
| 40 to 45 | Schema evolution, privacy, scaling |

**Common mistakes:** no version check on append; treating Kafka as the event store without per-stream concurrency; editing events to fix bugs; forgetting that views lag.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store events | Plus projections | Plus audit, ordering, concurrency needs |
| Event store | Any log | Per-stream order | Expected version, global feed, outbox |
| Command handling | Ignored | Load and append | Snapshots, rules, idempotent commands |
| Projections | Ignored | Read models | Idempotent, checkpoints, rebuilds |
| Consistency | Ignored | "Eventual" | Read-your-writes, cross-aggregate rules |
| Evolution | Ignored | Versioning | Upcasters, corrections, crypto-shredding |
| Scaling | Ignored | Sharding | Snapshots, partitioned projectors, tiering |

## 12. Concepts used

- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Schema evolution](../../concepts/02-databases/schema-evolution.md)
- [Distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)

## References

- Fowler, "Event Sourcing", 2005. https://martinfowler.com/eaaDev/EventSourcing.html
- Young, "Versioning in an Event Sourced System", 2017. https://leanpub.com/esversioning
- EventStoreDB documentation, "Event Sourcing". https://www.eventstore.com/event-sourcing
- Microsoft Azure Architecture Center, "Event Sourcing pattern". https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing
