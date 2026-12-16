# Microservice patterns: strangler, saga, outbox

> Module 6: Transactions and resilience · Depth: standard · Used in: e-commerce platform, payment system, food delivery, ride sharing, any "split the monolith" discussion

**In one line:** a small set of patterns makes microservices workable: each service owns its data, changes leave a service through an outbox, cross-service workflows run as sagas, reads across services use composition or replicated views, and migration happens gradually with a strangler fig.

<!-- anim: strangler -->

## 1. The problem it solves

Splitting a system into services lets teams deploy independently and scale parts separately. It also removes the things a single database gave for free: joins across all data, transactions across all tables, and one consistent view. Teams then fall into the same traps: services sharing one database (so they're not really independent), dual writes that lose events, chatty synchronous chains that fail together, and risky big-bang rewrites. The patterns on this page are the standard answers to those traps.

## 2. Intuition

Think of a growing company splitting into departments. Each department keeps its own files (database per service) and nobody walks into another department to edit its files directly; they send a memo (API call or event). Every memo sent is first logged in the department's own outgoing tray (outbox), so none is lost if someone goes home sick. A project that needs several departments is run by a project manager with a checklist (saga orchestrator). And when the company moves to a new building, it moves one department at a time while the old building stays open (strangler fig).

## 3. How it works

### Database per service

Each service owns its tables, and other services reach that data only through its API or its events. This gives independent schema changes, independent scaling and failure isolation. The costs: no cross-service joins and no cross-service transactions, which the next patterns address. A shared database between services is the most common reason a "microservices" system still has to be deployed together.

### Transactional outbox

To change your own data and tell others about it reliably, write the event to an `outbox` table in the **same local transaction** as the data change. A relay process (or change data capture reading the database log) publishes outbox rows to the broker and marks them sent. Delivery is at least once, so consumers deduplicate by event id. The mirror pattern on the consumer side is the **inbox**: record processed event ids in the same transaction as the effect.

<!-- anim: outbox -->

### Saga

A business action across services runs as a sequence of local transactions with compensating actions for undo, coordinated by an orchestrator or by events. See [Distributed transactions](distributed-transactions.md).

### Querying across services

| Pattern | How it works | Use when |
| --- | --- | --- |
| API composition | A gateway or a backend-for-frontend calls several services and joins in memory | Small result sets; a few services |
| CQRS read model | A service subscribes to others' events and keeps its own denormalised copy | Frequent queries across services, search, dashboards |
| Data replication via CDC | Stream another service's tables into a read-only copy | Analytics, reporting |

### Strangler fig

Migrate from a monolith gradually. Put a routing facade (proxy or API gateway) in front, build a new service for one slice of functionality, move its data, and route that slice's traffic to the new service, first a small percentage, then all. Repeat until the monolith is empty. An **anti-corruption layer** translates between the old model and the new one so the legacy design doesn't leak into new services.

### Other patterns worth naming

- **API gateway and backend for frontend (BFF):** one entry point per client type that handles auth, rate limits and composition.
- **Service discovery:** services register in a registry (Consul, Kubernetes DNS) so callers find healthy instances.
- **Sidecar and service mesh:** a proxy next to each service handles mTLS, retries, timeouts and tracing outside the application code.
- **Circuit breaker and bulkhead:** stop one slow dependency from taking down its callers. See [Circuit breaker](circuit-breaker.md).
- **Event-carried state transfer:** events include the data consumers need, so they don't call back for it.

### Diagram

```mermaid
flowchart TB
    WEB[Web app]:::client --> BFF[Web BFF]:::edge
    MOB[Mobile app]:::client --> BFF2[Mobile BFF]:::edge
    BFF --> OS[Order service]:::svc
    BFF --> CS[Catalog service]:::svc
    BFF2 --> OS
    BFF2 --> CS
    OS --> ODB[(Orders DB<br/>orders + outbox)]:::db
    CS --> CDB[(Catalog DB)]:::db
    ODB -.CDC.-> K[Event bus]:::queue
    K --> NS[Notification service]:::svc
    K --> SS[Search service<br/>read model]:::svc
    SS --> IDX[(Search index)]:::cache
    CDB -.CDC.-> K
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 4. Variants and trade-offs

| Decision | Option A | Option B |
| --- | --- | --- |
| Communication | Synchronous calls: simple, immediate answer, but failures cascade | Events: decoupled and resilient, but eventually consistent and harder to trace |
| Outbox relay | Polling the table: simple, small delay, extra load on the DB | CDC from the log (Debezium): no polling, low latency, more infrastructure |
| Migration | Strangler fig: gradual, reversible, longer | Big-bang rewrite: tempting, risky, often fails |
| Service size | Fewer, larger services: less network overhead | Many small services: more independence, more operational cost |
| Monolith first? | Modular monolith with clear boundaries, split later | Microservices from day one; only with a strong platform team |

## 5. In the interview

**When to bring it up:** when the design has several services that share data or a workflow, or when asked how you'd evolve or migrate a system. Name the pattern and the problem it solves in one sentence each.

**30-second explanation:** "Each service owns its database. The order service writes the order and an `OrderPlaced` event to its outbox in one transaction, and Debezium publishes it, so we never lose events. Checkout across order, inventory and payment is an orchestrated saga. The order history page needs product names, so the order service keeps a small read model of catalog data fed by catalog events instead of calling the catalog on every request."

**Follow-ups interviewers ask:**

- Why not just publish to Kafka after the commit? (Crash between the two loses the event; the outbox makes it atomic.)
- How do you join data across services? (API composition for small cases, a CQRS read model for frequent ones.)
- How would you split this monolith? (Strangler fig behind a facade, one bounded context at a time, starting with a low-risk, well-separated one.)

## 6. Practice

<details><summary>Q1. Your team wants to move "notifications" out of a monolith. Outline the steps.</summary>

Put a routing layer in front if there isn't one. Inside the monolith, replace direct notification calls with events written through an outbox ("send notification X to user Y"). Build the notification service to consume those events, starting in shadow mode (it processes but doesn't send, and you compare its decisions with the monolith's). Then switch sending to the new service for a small percentage of users and increase. Move notification preferences data to the new service with a backfill plus CDC to keep it in sync during the transition. Finally, delete the old code and tables from the monolith.

</details>

<details><summary>Q2. Two services share one database "for now", and every release needs both teams to coordinate. What would you change, and in what order?</summary>

First, make ownership explicit: assign each table to one service and forbid the other from writing it (database users with limited grants help). Next, replace the other service's direct reads with an API or with an event-fed read model. Then move each service's tables into its own schema and finally its own database. Use the outbox for any data the other service needs to hear about. Do it table by table, keeping both paths working until each cut-over is proven.

</details>

## 7. Related

- Concepts: [Distributed transactions](distributed-transactions.md), [Circuit breaker, retries and bulkheads](circuit-breaker.md), [Message queue fundamentals](../05-async-events/message-queues.md), [Event sourcing and CQRS](../05-async-events/event-sourcing-cqrs.md), [Proxy and reverse proxy](../04-performance/proxies.md)
- Problems: e-commerce platform, payment system, food delivery, notification system

## References

- Fowler, "StranglerFigApplication", 2004. https://martinfowler.com/bliki/StranglerFigApplication.html
- Richardson, "Pattern: Transactional outbox", microservices.io. https://microservices.io/patterns/data/transactional-outbox.html
- Richardson, "Pattern: Database per service", microservices.io. https://microservices.io/patterns/data/database-per-service.html
- Debezium documentation, "Outbox Event Router". https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html
- Newman, "Monolith to Microservices", O'Reilly, 2019.
