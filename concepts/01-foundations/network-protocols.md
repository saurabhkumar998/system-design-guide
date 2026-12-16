# Network protocols: HTTP, gRPC, WebSocket, DNS

> Module 1: Foundations and interview method · Depth: standard · Used in: every problem; especially chat, notification system, API gateway, load balancer, CDN

**In one line:** pick the protocol from the shape of the conversation: request and response (HTTP), typed calls between your own services (gRPC), the server pushing to the client (WebSocket or SSE), and finding a server in the first place (DNS).

## 1. The problem it solves

Every arrow on a design diagram is a protocol choice, and each one carries costs: round trips to set up, bytes per message, whether the server can push, how it behaves through load balancers and on bad mobile networks. Interviewers expect you to choose deliberately, for example "WebSocket for the chat connection, HTTP for history, gRPC between services", and to know what happens underneath when latency matters.

## 2. Intuition

DNS is the phone book: you look up a name to get a number. TCP is placing the call, and TLS is agreeing on a private language before you speak. HTTP is a polite exchange: you ask one question, you get one answer. WebSocket is leaving the line open so either side can talk at any time. gRPC is two colleagues who agreed on a form in advance, so they fill in fields instead of writing free text.

## 3. How it works

### The layers

```mermaid
flowchart TB
    A["Application: HTTP/1.1, HTTP/2, gRPC, WebSocket, SSE"]:::svc --> S["Security: TLS 1.3"]:::cache
    S --> T1["Transport: TCP (reliable, ordered byte stream)"]:::db
    S --> T2["Transport: QUIC over UDP (HTTP/3)"]:::db
    T1 & T2 --> N["Network: IP (addresses and routing)"]:::edge
    D["DNS: name → IP address"]:::queue -.-> N
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### The cost of a first request

Before any data flows, a new HTTPS connection over TCP needs a DNS lookup, a TCP handshake (one round trip) and a TLS 1.3 handshake (one more). With the server 80 ms away, the first byte of the response arrives after roughly 260 ms, before the server has done any work. Step through it, then compare a reused connection and HTTP/3:

<!-- anim: request-life -->

This is why services keep connections open and pooled, why CDNs terminate TLS close to users, and why HTTP/2 and HTTP/3 multiplex many requests over one connection.

### DNS

A DNS lookup turns `api.shop.com` into an IP address. The browser and operating system cache answers, then ask a recursive resolver, which (on a cache miss) walks the hierarchy from the root servers to the `.com` servers to the domain's authoritative servers.

```mermaid
sequenceDiagram
    participant B as Browser or OS
    participant R as Recursive resolver
    participant Root as Root server
    participant TLD as .com server
    participant A as Authoritative server
    B->>R: api.shop.com?
    alt cached at resolver
        R-->>B: 203.0.113.7 (TTL 300 s)
    else not cached
        R->>Root: api.shop.com?
        Root-->>R: ask the .com servers
        R->>TLD: api.shop.com?
        TLD-->>R: ask ns1.shop.com
        R->>A: api.shop.com?
        A-->>R: 203.0.113.7, TTL 300
        R-->>B: 203.0.113.7
    end
```

In system design, DNS also does **traffic steering**: GeoDNS returns the address of the nearest region, weighted records split traffic, and health-checked records drop a failed region. The catch is the TTL: clients may keep using an old answer until it expires, so failover by DNS takes about as long as the TTL (often 30 to 300 seconds).

### HTTP versions

| Version | Transport | Key idea | Weakness |
| --- | --- | --- | --- |
| HTTP/1.1 | TCP | Text, one request at a time per connection; keep-alive reuses connections | Browsers open about 6 connections per host to get parallelism |
| HTTP/2 | TCP | Binary frames, many streams multiplexed on one connection, header compression | One lost TCP packet stalls every stream (head-of-line blocking) |
| HTTP/3 | QUIC over UDP | Streams are independent; faster handshake; survives a change of network (Wi-Fi to mobile) | Some networks block or throttle UDP, so clients fall back to HTTP/2 |

### Talking between your own services: REST or gRPC

gRPC defines services and messages in Protocol Buffers, generates client and server code, and runs over HTTP/2. Messages are compact binary, calls are typed, and it supports streaming in both directions. REST with JSON is easier to debug, works everywhere (browsers, curl, any language) and is easy to cache with plain HTTP.

### Server push: polling, long polling, SSE, WebSocket

| Technique | How | Good for | Cost |
| --- | --- | --- | --- |
| Short polling | Client asks every N seconds | Rare updates, simple clients | Many empty requests; delay up to N seconds |
| Long polling | Server holds the request until there is news | Fallback when nothing else works | One request per message; awkward at scale |
| Server-Sent Events (SSE) | One long HTTP response streaming events, server to client only | Notifications, live scores, LLM token streaming | One-way only |
| WebSocket | Upgrades an HTTP connection to a two-way message channel | Chat, multiplayer, collaborative editing | Stateful connections: harder load balancing, reconnect logic |

The [real-time delivery](../08-specialised/realtime-delivery.md) page goes deep on these, with a shared timeline animation.

## 4. Variants and trade-offs

| Need | Choose | Why |
| --- | --- | --- |
| Public API for third parties | REST over HTTPS with JSON | Universal, cacheable, easy to document and debug |
| Service-to-service, high volume | gRPC | Compact, typed contracts, streaming, generated clients |
| Browser to server, two-way, low latency | WebSocket | Full duplex over one connection |
| Server to browser updates only | SSE | Plain HTTP, automatic reconnect, simpler than WebSocket |
| Mobile app on flaky networks | HTTP/3 where supported | Connection migration and no head-of-line blocking |
| Flexible queries from many clients | GraphQL | Client asks for exactly the fields it needs; harder to cache and rate-limit |
| Fire-and-forget metrics or game state | UDP | No handshake or retransmission; losing some packets is fine |

## 5. Numbers to remember

| Item | Rough value |
| --- | --- |
| TCP handshake | 1 round trip |
| TLS 1.3 handshake | 1 round trip (0 on resumption with 0-RTT) |
| QUIC plus TLS | 1 round trip, 0 on resumption |
| DNS lookup, cached nearby | 1 to 20 ms; uncached can be 100 ms or more |
| HTTP/1.1 headers | Often 500 bytes to 1 KB per request, uncompressed |
| Protobuf vs JSON size | Often several times smaller, varies by message |
| Idle WebSocket connection | Tens of KB of server memory |

## 6. Failure modes

- **Stale DNS after failover:** clients keep hitting the dead region until the TTL expires. Keep TTLs low on records you may fail over, and use anycast or a global load balancer for faster switching.
- **Load balancer imbalance with long-lived connections:** HTTP/2, gRPC and WebSocket connections stick to one backend. New servers get no traffic until clients reconnect. Use request-level (layer 7) balancing for gRPC, and cap connection lifetime so clients rebalance.
- **Reconnect storms:** when a WebSocket server restarts, all its clients reconnect at once. Add jittered backoff on the client.
- **Head-of-line blocking:** on lossy mobile networks, HTTP/2 over TCP stalls all streams on one lost packet; HTTP/3 avoids it.

## 7. In the interview

**When to bring it up:** whenever you draw a connection whose behaviour matters: the client channel in chat or live features, calls between services on a hot path, or global traffic routing.

**30-second version:** "Clients talk to us over HTTPS with REST for normal actions. For live messages we keep a WebSocket per online user, behind a layer 7 load balancer that supports upgrades. Internal services call each other with gRPC over pooled HTTP/2 connections. GeoDNS sends users to the nearest region, with a 60-second TTL so failover is quick."

**Follow-ups:** Why not WebSocket for everything? How do you load balance WebSockets? What happens to open connections during a deploy? Why is gRPC hard to call from a browser? (It needs gRPC-Web or a proxy.)

## 8. Practice

<details><summary>Q1. Users in Australia see 1.2 s page loads; users in the US see 300 ms. The page makes 4 sequential API calls to a US region. Explain, and fix it.</summary>

A round trip from Australia to the US is about 150 to 200 ms. A new connection needs DNS, TCP and TLS (about 2 round trips) and then 4 sequential calls each cost a round trip: roughly 6 round trips × 180 ms ≈ 1.1 s. Fixes: terminate TLS at a nearby CDN edge and reuse connections to the origin; combine the 4 calls into 1 (or run them in parallel); cache responses at the edge; and eventually serve from a region in Asia-Pacific.

</details>

<details><summary>Q2. A stock-ticker page needs price updates every second. WebSocket or SSE?</summary>

SSE. Data flows only from server to client, SSE works over plain HTTP (simpler proxies and auth), and browsers reconnect automatically and resume from the last event ID. WebSocket adds two-way capability the page does not need.

</details>

## 9. Related

- Concepts: [real-time delivery](../08-specialised/realtime-delivery.md), [load balancing](../04-performance/load-balancing.md), [CDN](../04-performance/cdn.md), [API contract design](api-design.md)
- Problems: chat, notification system, API gateway, load balancer

## References

- RFC 9114, HTTP/3; RFC 9000, QUIC; RFC 8446, TLS 1.3. https://www.rfc-editor.org/rfc/rfc9114
- gRPC documentation, "Introduction to gRPC". https://grpc.io/docs/what-is-grpc/introduction/
- MDN, "Server-sent events" and "The WebSocket API". https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events
- Cloudflare Learning Center, "What is DNS?". https://www.cloudflare.com/learning/dns/what-is-dns/
