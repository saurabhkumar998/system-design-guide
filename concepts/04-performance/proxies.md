# Proxy and reverse proxy

> Module 4: Performance and traffic · Depth: short explainer · Used in: API gateway, load balancer, CDN, rate limiter, service mesh

**In one line:** a proxy is a middleman for network requests; a forward proxy acts for clients, and a reverse proxy acts for servers.

<!-- anim: proxy-kinds -->

## 1. The problem it solves

Clients and servers often should not talk directly. A company wants to filter and log what employees reach on the internet. A website wants one public entry point that hides its many servers, handles TLS, blocks abuse and caches common responses. Putting a middleman in the path gives one place to apply those rules without changing every client or every server.

## 2. Intuition

A forward proxy is like a personal assistant who makes phone calls for you: the person on the other end talks to the assistant and may never learn your number. A reverse proxy is like a company's reception desk: callers only ever reach the front desk, which decides which department handles the call. Same middleman idea, but working for opposite sides.

## 3. How it works

| | Forward proxy | Reverse proxy |
| --- | --- | --- |
| Acts on behalf of | Clients | Servers |
| Who configures it | The client side (browser settings, company network) | The server side (DNS points the domain at it) |
| Who is hidden | The client's address, from the server | The servers' addresses and layout, from the client |
| Typical jobs | Content filtering, egress control, caching, anonymity | TLS termination, load balancing, routing by path, caching, compression, rate limits, auth, WAF |
| Examples | Squid, corporate web gateways, VPN egress | nginx, HAProxy, Envoy, Traefik, Cloudflare |

Things a reverse proxy commonly does, in the order a request meets them:

1. **TLS termination:** decrypts HTTPS once, so backends deal with plain HTTP inside the private network (or re-encrypt with mTLS).
2. **Security:** blocks bad IPs, applies a web application firewall, enforces rate limits.
3. **Routing:** `/api/*` to the API pool, `/static/*` to object storage, `/ws` to the WebSocket pool.
4. **Caching and compression:** serves repeated responses itself and gzips or brotli-compresses text.
5. **Load balancing and health checks:** picks a healthy backend. See [Load balancing](load-balancing.md).
6. **Adds headers:** `X-Forwarded-For` (original client IP), `X-Request-Id` for tracing.

Load balancer, reverse proxy and API gateway overlap a lot. A **load balancer** is a reverse proxy whose main job is spreading load. An **API gateway** is a reverse proxy with API-specific features: authentication, per-client quotas, request transformation and API keys. A **sidecar proxy** (Envoy in a service mesh) is a reverse and forward proxy that runs next to each service.

```mermaid
flowchart TB
    U[Users]:::client --> RP[Reverse proxy<br/>TLS, WAF, rate limit, cache]:::edge
    RP -->|/api| API[API servers]:::svc
    RP -->|/static| S3[(Object storage)]:::db
    RP -->|/ws| WS[WebSocket servers]:::svc
    API --> SC[Sidecar proxy<br/>mTLS, retries]:::edge --> PAY[Payment service]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 4. Variants and trade-offs

| Benefit | Cost |
| --- | --- |
| One place for TLS, security and routing rules | An extra network hop (well under a millisecond inside a data centre) |
| Backends can change without clients noticing | The proxy must be redundant, or it is a single point of failure |
| Caching and compression save backend work | Misconfigured caching can serve one user's private data to another |
| Hides internal layout | Backends lose the real client IP unless headers are trusted and passed correctly |

## 5. In the interview

Draw one reverse proxy or load balancer box at the entrance of almost every design and say what it does: "terminates TLS, rate limits, routes by path, balances across stateless app servers." If the design has many microservices, call the entry box an API gateway and mention auth and quotas. Mention forward proxies only when the problem is about controlling outbound traffic, such as a web crawler that must spread requests across egress IPs.

## 6. Practice

<details><summary>Q1. After adding nginx in front of your app, all requests in your logs come from 10.0.0.5. Why, and how do you fix it?</summary>

The app now sees the proxy's connection, so the source address is the proxy's private IP. Configure nginx to add `X-Forwarded-For` (or the standard `Forwarded` header) with the real client IP, and configure the app to trust that header only when it comes from the proxy's address. Otherwise a client could forge the header to bypass IP rate limits.

</details>

<details><summary>Q2. Is a CDN a forward or a reverse proxy?</summary>

A reverse proxy. It is configured by the website owner (their DNS points at the CDN), it acts on behalf of the origin servers, and it hides them from users while caching their content at the edge.

</details>

## 7. Related

- Concepts: [Load balancing](load-balancing.md), CDN and edge delivery, [Caching patterns](caching.md), [Network protocols](../01-foundations/network-protocols.md)
- Problems: API gateway, load balancer, web crawler, rate limiter

## References

- nginx documentation, "NGINX Reverse Proxy". https://docs.nginx.com/nginx/admin-guide/web-server/reverse-proxy/
- MDN Web Docs, "X-Forwarded-For". https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/X-Forwarded-For
- Envoy documentation, "What is Envoy". https://www.envoyproxy.io/docs/envoy/latest/intro/what_is_envoy
