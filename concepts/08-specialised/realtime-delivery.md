# Real-time delivery: WebSocket, SSE, polling

> Module 8: Specialised systems and operations · Depth: deep dive · Used in: chat system, notifications, live comments, collaborative editing, ride tracking, stock tickers, online games, streaming AI responses

**In one line:** to get updates to users the moment they happen, either have clients ask repeatedly (polling) or keep a connection open so the server can push (long polling, Server-Sent Events, WebSocket), and then build a connection layer that knows which server holds each user.

<!-- anim: rt-compare -->

## 1. The problem it solves

HTTP was designed as request and response: the client asks, the server answers. But a chat message, a driver's new position or a price change happens on the server's schedule, not the client's. If the client has to ask, it either asks too often (wasting requests and battery) or too rarely (stale data). Real-time features need a way for the server to reach the client within a fraction of a second, for millions of users at once, across many servers.

## 2. Intuition

Waiting for a parcel. Short polling is walking to the post office every hour to ask "anything for me?". Long polling is waiting at the counter until something arrives, then queuing again. Server-Sent Events is a courier who stays at your door and hands you each parcel as it comes. A WebSocket is a phone line that stays open in both directions, so either of you can speak at any moment.

## 3. How it works

### The four options

| | Short polling | Long polling | Server-Sent Events (SSE) | WebSocket |
| --- | --- | --- | --- | --- |
| Direction | Client asks | Client asks, server answers when ready | Server to client | Both ways |
| Transport | Repeated HTTP requests | Held HTTP requests | One long HTTP response (`text/event-stream`) | Upgraded TCP connection with framed messages |
| Latency | Up to the interval | Low | Low | Lowest |
| Overhead per update | Full request, mostly empty responses | A new request per message | A few bytes | A few bytes |
| Reconnect and resume | Trivial | Simple | Built in (`Last-Event-ID`) | You build it |
| Infrastructure | Plain HTTP, easy to cache and balance | Plain HTTP, holds connections | Plain HTTP, works through most proxies, HTTP/2 multiplexed | Needs proxy and load balancer support for upgrades and long-lived connections |
| Good for | Rare updates, simple dashboards | Fallback where nothing else works | Feeds, notifications, live scores, streaming AI output | Chat, collaboration, games, anything client-to-server heavy |

Also worth knowing: **WebTransport** (over HTTP/3 and QUIC) for low-latency streams and unreliable datagrams, **mobile push** (APNs, FCM) for reaching apps in the background, and **webhooks** for server-to-server notifications.

### The connection layer

Long-lived connections change how you build servers:

- **Connection gateways:** a tier of servers whose only job is holding connections (often hundreds of thousands each, using event-driven I/O). They are thin; business logic lives behind them.
- **Presence / routing registry:** a shared store (Redis, or a consistent-hash ring) that maps user or device to the gateway holding their connection, with a TTL refreshed by heartbeats.
- **Fan-out:** to deliver, look up the user's gateway and send to it directly, or publish to a channel that gateways subscribe to (Redis pub/sub, NATS, Kafka). For group chats and live events, fan out to many gateways.
- **Heartbeats:** ping/pong every 20 to 60 seconds to detect dead connections and keep NAT and proxy mappings alive.
- **Reconnection:** clients reconnect with exponential backoff and jitter, and resume from the last sequence number they saw; the server replays missed messages from storage.
- **Delivery guarantees:** the socket is not the source of truth. Store messages first, give them per-conversation sequence numbers, and have clients acknowledge. Offline users get a push notification and sync on reconnect.

<!-- anim: ws-fanout -->

## 4. Architecture diagram

```mermaid
flowchart TB
    C1[Mobile and web clients]:::client --> LB[L4 load balancer<br/>long-lived TCP]:::edge
    LB --> G1[WS gateway 1]:::edge
    LB --> G2[WS gateway 2]:::edge
    LB --> GN[WS gateway N]:::edge
    G1 --> CS[Chat service]:::svc
    G2 --> CS
    GN --> CS
    CS --> DB[(Messages DB<br/>partitioned by conversation)]:::db
    CS --> PR[(Presence<br/>user to gateway, TTL)]:::cache
    CS --> BUS[Pub/sub bus<br/>one channel per gateway]:::queue
    BUS --> G1
    BUS --> G2
    BUS --> GN
    CS --> PN[Push notification service<br/>APNs and FCM]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 5. Workflow

### Happy path: connect, then receive

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Gateway 4
    participant P as Presence
    participant S as Chat service
    C->>G: WebSocket upgrade with token
    G->>G: verify token, user 7
    G->>P: user 7 on gateway 4, TTL 60 s
    C->>G: resume after seq 810
    G->>S: fetch messages after 810
    S-->>G: 811
    G-->>C: 811
    loop every 30 s
        C->>G: ping
        G->>P: refresh TTL
    end
    S->>G: new message 812 for user 7
    G-->>C: 812
    C->>G: ack 812
```

### Failure path: a gateway crashes

1. Gateway 4 dies, dropping 200,000 connections at once.
2. Clients notice (socket closed or missed pong) and reconnect with exponential backoff and **jitter**, so 200,000 reconnects are spread over a minute instead of hitting the remaining gateways in one second.
3. The load balancer sends them to healthy gateways. Each registers the user in presence, replacing the stale entry (which would also expire through its TTL).
4. Each client resumes from its last acknowledged sequence number; messages sent during the gap are replayed from storage. Nothing is lost because the socket was never the source of truth.

## 6. Animation and simulator

The stepper at the top compares short polling, long polling, SSE and WebSocket side by side. The stepper above follows one chat message between two users on different gateway servers. The calculator below shows why polling gets expensive: with a million online users polling every 5 seconds you serve 200,000 requests per second, nearly all of them empty.

<!-- anim: rt-calc -->

## 7. Variants and trade-offs

### Choosing

| Requirement | Pick |
| --- | --- |
| Server pushes updates, client rarely sends (feeds, notifications, scores, AI token streaming) | SSE |
| Frequent messages both ways (chat with typing, collaboration, games) | WebSocket |
| Updates every few minutes, simplest possible | Short polling |
| App in the background or closed | Mobile push notification, then sync on open |
| Very restrictive network | Long polling fallback (libraries like Socket.IO do this automatically) |

### Scaling connections

| Concern | Approach |
| --- | --- |
| Memory per connection | Event-driven servers (Netty, Go, Node, Erlang/Elixir) at a few KB to tens of KB per idle connection |
| Load balancing | Balance at connect time (least connections); connections then stay put. Drain gateways slowly during deploys. |
| Routing messages | Presence registry plus direct send, or pub/sub channels per gateway or per topic |
| Huge fan-out (live event with 1M viewers) | Hierarchical fan-out: publish once, gateways each deliver to their local subscribers; batch and sample (show "12k comments" not every comment) |
| Ordering | Per-conversation sequence numbers assigned at write time |

## 8. Numbers to remember

| Item | Rough value |
| --- | --- |
| Idle WebSocket connections per tuned server | 100k to 1M+ |
| Memory per idle connection | A few KB to about 50 KB depending on stack and buffers |
| Heartbeat interval | 20 to 60 s |
| Typical NAT/proxy idle timeout | 60 s to a few minutes |
| WebSocket frame overhead | 2 to 14 bytes per message |
| Polling load | Users ÷ interval requests per second (1M users, 5 s means 200k req/s) |

Example: 10 million concurrent users at 200k connections per gateway needs 50 gateways, plus about 30% headroom for a gateway failing and for reconnect surges.

## 9. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Reconnect storm | A deploy or crash drops many connections and they all reconnect at once | Backoff with jitter, slow drain during deploys, connection-rate limits |
| Stale presence | Messages routed to a gateway that no longer holds the user | TTL on presence, refresh on heartbeat, fall back to storage plus push |
| Messages lost in transit | Socket broke between send and receipt | Store first, sequence numbers, client acks, resume on reconnect |
| Proxy kills idle connections | Silent disconnects after 60 s | Heartbeats shorter than the idle timeout |
| Hot room | One chat room or live event overloads one server | Shard the room's fan-out, sample or batch updates |
| Slow consumer | A client on a bad network can't keep up; buffers grow | Per-connection send buffer limits; drop or coalesce updates (latest location only) |

## 10. Used in practice

- **Slack:** keeps a WebSocket per client to gateway servers, with a separate service tracking which channels each gateway's users belong to, so messages fan out only to the gateways that need them.
- **WhatsApp:** Erlang servers holding very large numbers of connections each, with messages stored until the recipient acknowledges.
- **Discord:** Elixir gateways with WebSocket connections, guild (server) processes that fan out events, and careful handling of very large guilds.
- **AI chat products:** stream model output to the browser token by token, commonly with SSE.

## 11. In the interview

**When to bring it up:** chat, notifications, live updates, collaboration, tracking, gaming. Decide the transport, then spend your time on the connection layer: gateways, presence, fan-out, ordering, offline delivery and reconnects.

**30-second explanation:** "Clients keep a WebSocket to a gateway tier behind an L4 balancer. Gateways authenticate, register the user in a Redis presence map with a 60-second TTL, and forward messages to the chat service, which stores each message with a per-conversation sequence number before delivering. Delivery looks up the recipient's gateway and publishes to that gateway's channel. Offline users get a push notification and sync by sequence number on reconnect. Clients reconnect with jittered backoff."

**Follow-ups interviewers ask:**

- How do you know which server a user is on? (Presence registry with TTL, or consistent hashing of user to gateway.)
- What if a message is sent while the user's connection is dropping? (It's stored; the client resumes from its last seq.)
- Why not SSE for chat? (It works for receiving; sending would go over separate HTTP requests. WebSocket is simpler for heavy two-way traffic.)
- How do you deploy gateways without disconnecting everyone at once? (Drain a few at a time; ask clients to reconnect gradually.)

## 12. Practice

<details><summary>Q1. A live sports app shows scores to 5 million concurrent users. Updates happen a few times a minute. Which transport and why?</summary>

SSE (or WebSocket used one-way). Updates flow only from server to client, SSE works over plain HTTP and HTTP/2, reconnects automatically and resumes with `Last-Event-ID`. Polling every 5 seconds would be 1 million requests per second, almost all empty. For fan-out, publish each score once to a pub/sub bus; each of about 25 to 50 edge servers holds 100k to 200k streams and writes the update to all local subscribers. A CDN that supports streaming can carry part of the load. Mobile apps in the background get push notifications for key events only.

</details>

<details><summary>Q2. After a deploy, the chat service sees a huge spike in CPU and database reads for two minutes. What happened, and how do you smooth it?</summary>

The deploy restarted gateways, dropping their connections; every client reconnected almost immediately and each asked to resume from its last sequence number, so the database served millions of "give me messages after N" queries at once. Smooth it by rolling the deploy across gateways a few at a time, draining connections gradually (ask clients to reconnect over a randomised window), using exponential backoff with jitter in clients, and serving recent messages per conversation from a cache so resume reads rarely hit the database.

</details>

<details><summary>Q3. Each user can be logged in on a phone, a laptop and a tablet. How does delivery change?</summary>

Track presence per device, not per user: `user 7 → {phone: gateway 3, laptop: gateway 9}`. Deliver to every connected device and send push notifications to offline ones (respecting settings). Keep a per-device last-acknowledged sequence so each device resumes independently. Read receipts and "seen" state are per user, synced to all devices as their own events.

</details>

## 13. Related

- Concepts: [Network protocols](../01-foundations/network-protocols.md), [Load balancing](../04-performance/load-balancing.md), [Message queue fundamentals](../05-async-events/message-queues.md), [Redis patterns](../04-performance/redis-patterns.md), [Backpressure](../06-transactions-resilience/backpressure.md)
- Problems: chat system, notification system, live comments, collaborative editor, ride sharing tracking

## References

- RFC 6455, "The WebSocket Protocol". https://www.rfc-editor.org/rfc/rfc6455
- WHATWG HTML Standard, "Server-sent events". https://html.spec.whatwg.org/multipage/server-sent-events.html
- Slack Engineering, "Real-time Messaging". https://slack.engineering/real-time-messaging/
- Discord Engineering, "How Discord Scaled Elixir to 5,000,000 Concurrent Users". https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users
- MDN Web Docs, "WebTransport API". https://developer.mozilla.org/en-US/docs/Web/API/WebTransport_API
