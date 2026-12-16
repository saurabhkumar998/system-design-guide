# Design user presence (online status)

> Tier: More problems · Difficulty: medium · Concepts: [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [message queues](../../concepts/05-async-events/message-queues.md), [sharding](../../concepts/03-distributing-data/sharding.md), [gossip](../../concepts/03-distributing-data/gossip.md)

**In one line:** show whether each user is online, idle or offline (and when they were last seen) to the people who can see them, updated within seconds, for hundreds of millions of users, without fan-out exploding.

<!-- anim: up-heartbeat -->

## 1. Clarify requirements

**Functional**

- States: online, idle (away), offline with last-seen time; optional "invisible" privacy setting.
- Multiple devices: online if any device is active.
- Contacts see status changes in near real time while looking at a list or chat.
- Query: status of a batch of users (for a contact list).

**Non-functional**

- 500M daily users, 100M online at peak.
- Status changes visible within 5 to 10 seconds; offline detection within about a minute.
- Avoid flicker on unstable mobile networks.
- Presence is soft state: losing it briefly is acceptable, it rebuilds from connections.

**Out of scope:** typing indicators (similar but shorter-lived), message delivery.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Online users | 100M | 100M presence keys, about 100 bytes each: 10 GB in memory |
| Heartbeats | 100M ÷ 30 s | About 3.3M per second, so heartbeats must be cheap |
| Status changes | Each user changes state about 20 times a day | 500M × 20 ÷ 86,400: about 120K per second |
| Naive fan-out | 120K × 300 friends | 36M messages per second: too many |
| Watched fan-out | Only contacts currently on screen, about 10 | About 1.2M per second |

<!-- anim: est-calc -->

## 3. API design

```text
Over the existing WebSocket:
-> heartbeat {state: active|idle}                  (or piggyback on any traffic)
-> subscribe_presence {user_ids: [...]}            (contacts currently visible)
-> unsubscribe_presence {user_ids}
<- presence {user_id, state, last_seen?}
HTTP:
GET /v1/presence?ids=u1,u2,...    -> [{user_id, state, last_seen}]
PUT /v1/me/presence-settings {visibility: everyone|contacts|nobody}
```

## 4. Data model

```mermaid
erDiagram
    PRESENCE {
        string user_id PK
        string state "online, idle"
        string devices "device to gateway, ttl"
        timestamp updated_at
    }
    LAST_SEEN {
        string user_id PK
        timestamp last_seen
    }
    SUBSCRIPTION {
        string watched_user PK
        string gateway_id PK
        int local_watchers
    }
    SETTINGS {
        string user_id PK
        string visibility
    }
```

## 5. High-level design

```mermaid
flowchart TB
    APP[Clients]:::client --> GW[Connection gateways<br/>WebSockets, local subscriptions]:::edge
    GW -->|connect, disconnect, heartbeat| PS[Presence service<br/>sharded by user]:::svc
    PS --> KV[(Presence store<br/>in memory, TTL keys)]:::cache
    PS --> LS[(Last seen<br/>durable KV)]:::db
    PS --> BUS[[Pub/sub<br/>channel per user, per shard]]:::queue
    BUS --> GW
    API[Presence query API]:::svc --> KV
    API --> PRIV[(Privacy settings)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: up-flow -->

### A status change reaching a watcher

```mermaid
sequenceDiagram
    participant A as Asha device
    participant G1 as Gateway 1
    participant P as Presence shard
    participant B as Pub sub
    participant G2 as Gateway 2
    participant R as Ravi device
    R->>G2: subscribe presence asha
    G2->>B: subscribe channel asha
    A->>G1: connect
    G1->>P: online asha
    P->>P: set key with TTL, compare old state
    P->>B: publish asha online
    B->>G2: asha online
    G2->>R: presence update
```

1. Gateways hold connections and report connect, disconnect and (batched) heartbeats to the presence shard that owns the user.
2. The presence store keeps a key per online user with a TTL refreshed by heartbeats; it publishes only real state changes, not every heartbeat.
3. Clients subscribe to the presence of users on screen; gateways aggregate local subscriptions and subscribe once per watched user to the pub/sub system.
4. Status changes flow through pub/sub to gateways with watchers, which push them to clients; privacy settings filter what each watcher may see.
5. Going offline writes last-seen durably once.
6. Failure path: if a presence shard dies, its keys are lost; gateways re-report their connected users to the replacement and presence rebuilds within one heartbeat interval.

## 6. Deep dives

### Deep dive 1: detecting offline

- Clean disconnects are immediate. Crashes and lost networks are detected by missed heartbeats (TTL expiry).
- Short timeouts detect faster but cost more heartbeats and cause flicker; a grace period after disconnect hides quick reconnects.
- Heartbeats can be gateway-side: the gateway already knows the socket is alive (TCP keepalive or ping frames) and refreshes TTLs in batches, so clients do not send extra messages.
- Idle comes from the client (no input for N minutes, app in background).

### Deep dive 2: controlling fan-out

- Subscribe on view: only contacts on screen need live updates; others are fetched on demand when a list opens.
- Large groups: do not fan out presence to a 10K-member channel; show counts or fetch lazily.
- Coalesce rapid changes (online, idle, online within seconds) and rate-limit updates per user.
- Celebrities with millions of followers: presence is not shown, or only fetched on demand.

<!-- anim: ws-fanout -->

### Deep dive 3: storage and scale

- Presence is soft state in memory (Redis-like), sharded by user id; no replication needed if it can be rebuilt from gateways quickly.
- Last seen is durable but written rarely (on offline).
- Multi-region: each region holds presence for users connected there; queries for remote users go to the user's home region or a replicated summary.
- Privacy checks happen at read and fan-out time.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::client --> S1[Server]:::svc --> D1[(DB row per user updated on every heartbeat)]:::db
    end
    subgraph X100[100x]
      C2[Clients]:::client --> G2[Gateways batching heartbeats]:::edge
      G2 --> P2[Presence shards in memory]:::cache
      P2 --> B2[[Pub/sub per watched user]]:::queue --> G2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Heartbeat writes | Millions per second | In-memory store, gateway batching, longer intervals |
| Fan-out | Large friend lists, groups | Subscribe on view, lazy fetch, coalescing |
| Flicker | Mobile networks | Grace period before offline |
| Shard loss | Node failure | Rebuild from gateways |
| Reconnect storms | Gateway restart | Jittered reconnects, rate limits |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Soft state in memory | Durable DB for presence | Write rate; it can be rebuilt |
| Subscribe on view | Push to all friends | Fan-out cost |
| Grace period | Instant offline | Less flicker, slightly slower detection |
| Publish only state changes | Publish every heartbeat | Orders of magnitude less traffic |

## 9. Senior signals

- Computes the naive fan-out and shows why subscribe-on-view is needed.
- Tunes heartbeat interval, timeout and grace with their trade-offs.
- Treats presence as soft state and plans rebuilds.
- Handles multiple devices, idle and privacy.
- Avoids per-heartbeat durable writes.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify states, devices, latency, privacy |
| 5 to 10 | Estimate heartbeats and fan-out |
| 10 to 15 | API and data model |
| 15 to 25 | Gateways, presence shards, pub/sub |
| 25 to 35 | Offline detection and fan-out control |
| 35 to 45 | Scaling, failure, trade-offs |

**Common mistakes:** writing every heartbeat to a database; pushing every change to every friend; no grace period; forgetting multi-device.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Online flag | Plus last seen | Plus devices, idle, privacy, latency |
| Estimation | None | Users online | Heartbeat rate and fan-out numbers |
| Detection | Polling DB | Heartbeats | TTL, grace, gateway-side liveness |
| Fan-out | Push to all | Pub/sub | Subscribe on view, coalescing, large group rules |
| Storage | SQL rows | Cache | Sharded soft state, durable last seen |
| Failure | Ignored | Replicas | Rebuild from gateways, reconnect storms |
| Scale | Ignored | More servers | Batching, regions, rate limits |

## 12. Concepts used

- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Gossip](../../concepts/03-distributing-data/gossip.md)

## References

- Redis documentation, "EXPIRE". https://redis.io/docs/latest/commands/expire/
- Redis documentation, "Pub/Sub". https://redis.io/docs/latest/develop/interact/pubsub/
