# CDN and edge delivery

> Module 4: Performance and traffic · Depth: standard · Used in: video streaming, image hosting, news feed (media), file sharing, [URL shortener](../../problems/arch25/url-shortener.md) (redirect caching), web apps of every size

**In one line:** a content delivery network keeps copies of your content in hundreds of locations near users, so most requests are answered a few milliseconds away instead of from your origin across the world.

<!-- anim: cdn-path -->

## 1. The problem it solves

Distance costs time. Light in fibre takes about 70 ms each way between Mumbai and Virginia, and loading one page can take several round trips (DNS, TCP, TLS, then the requests themselves). A user far from your servers waits hundreds of milliseconds before anything appears. On top of that, big files like images and video use huge amounts of bandwidth, and serving all of it from one origin would need enormous network capacity and would fall over in a traffic spike.

A CDN fixes both. It serves content from a **point of presence (PoP)** near the user, cutting the round trip to a few milliseconds, and it absorbs most of the bandwidth so the origin only sees a small share of requests.

## 2. Intuition

A publisher could ship every book from one warehouse, which means slow delivery for anyone far away. Instead it keeps copies of popular books in local bookshops. Most readers buy from the nearest shop. Only when a shop runs out does it order from a regional depot, and only when the depot runs out does anyone go to the warehouse. When a new edition comes out, the publisher gives it a new ISBN, so nobody mistakes the old copies for the new one.

## 3. How it works

### Getting the user to the nearest edge

- **DNS-based:** `cdn.example.com` is a CNAME to the CDN. The CDN's DNS looks at where the resolver is and answers with the IP of a nearby, healthy PoP.
- **Anycast:** the same IP is announced from every PoP, and internet routing delivers packets to the closest one. Cloudflare and many others work this way.

### Cache hierarchy

1. **Edge PoP:** hundreds of them, in many cities. Small caches, closest to users.
2. **Origin shield (mid-tier):** a few regional caches that all edges in an area ask on a miss. This raises the overall hit ratio and protects the origin.
3. **Origin:** your object storage (S3, GCS) and app servers. Only sees misses from the shield.

### What controls caching

The origin's HTTP headers tell every cache what to do:

| Header | Meaning | Example |
| --- | --- | --- |
| `Cache-Control: max-age=N` | Browsers and CDNs may reuse for N seconds | `max-age=31536000, immutable` for versioned files |
| `s-maxage=N` | Like max-age, but only for shared caches such as CDNs | HTML: `max-age=0, s-maxage=60` |
| `no-store` / `private` | Never store, or store only in the user's own browser | Account pages, anything personalised |
| `stale-while-revalidate=N` | Serve the old copy for N seconds while fetching a new one in the background | Avoids a slow request at every expiry |
| `ETag` / `Last-Modified` | Lets a cache ask "has it changed?" and get a small `304 Not Modified` | Revalidating HTML or JSON |
| `Vary` | Which request headers change the response | `Vary: Accept-Encoding`; avoid `Vary: Cookie` (kills the hit ratio) |

### Updating content

- **Versioned URLs (best):** put a content hash or version in the file name (`app.3f9a1c.js`). A new build is a new URL, so there is nothing to invalidate and old files can be cached forever.
- **Purge (invalidation) API:** tell the CDN to drop a path or a tag. Takes seconds to minutes to reach every edge and causes a burst of misses at the origin.
- **Short TTL:** for HTML and API responses that change, cache for seconds to minutes and use stale-while-revalidate.

### Push vs pull

| | Pull CDN | Push CDN |
| --- | --- | --- |
| How content gets there | Edge fetches from origin on the first miss | You upload content to the CDN ahead of time |
| Good for | Most websites and APIs; large, changing catalogues | Large files known in advance (a game patch, a launch video) |
| Downside | First user per edge pays the miss | You manage uploads and storage; wasted space for unpopular files |

### More than static files

Modern CDNs also cache API responses, run code at the edge (Cloudflare Workers, Lambda@Edge) for redirects, A/B tests or auth checks, terminate TLS close to users, absorb DDoS attacks, and accelerate uncacheable dynamic requests by holding warm connections back to the origin over their own backbone.

## 4. Architecture diagram

```mermaid
flowchart TB
    U1[Users in India]:::client --> E1[Edge PoP Mumbai]:::cache
    U2[Users in Germany]:::client --> E2[Edge PoP Frankfurt]:::cache
    U3[Users in US East]:::client --> E3[Edge PoP Virginia]:::cache
    E1 --> SH1[Origin shield<br/>Singapore]:::cache
    E2 --> SH2[Origin shield<br/>Frankfurt]:::cache
    E3 --> SH2
    SH1 --> O[(Origin<br/>object storage + app)]:::db
    SH2 --> O
    BUILD[Build pipeline]:::svc -->|upload app.3f9a1c.js| O
    BUILD -.->|purge index page| E1
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

## 5. Workflow: serving a private video with signed URLs

Paid or private content still goes through the CDN, but the edge checks a signature before serving it.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as App server
    participant E as CDN edge
    participant O as Origin storage
    C->>A: GET /watch/movie-77 with session cookie
    A->>A: check the user may watch it
    A-->>C: playlist URL signed with expiry in 1 hour
    C->>E: GET segment with signature and expiry
    E->>E: verify signature with shared key and check expiry
    alt valid and cached
        E-->>C: 200 segment from cache
    else valid and not cached
        E->>O: GET segment
        O-->>E: 200 segment
        E-->>C: 200 segment
    else expired or tampered
        E-->>C: 403 Forbidden
    end
```

Failure path: if the origin is down, a CDN set to **serve stale on error** keeps answering from its cached copies, so users see slightly old content instead of errors. Without that setting, every expired object turns into a 5xx.

## 6. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Long TTL vs short TTL | Long: higher hit ratio, cheaper; stale content unless URLs are versioned. Short: fresher, more origin load. |
| Versioned URLs vs purge | Versioned: instant and safe, needs a build step. Purge: works for fixed URLs, slow to spread, bursty. |
| Cache API responses or not | Big savings for public, shared data; dangerous for personalised data (set `private`). |
| One CDN vs multi-CDN | Multi-CDN adds resilience and better pricing per region, but needs traffic steering and consistent config. |
| Edge compute | Lower latency for logic like redirects; limited runtime, harder debugging, logic split across places. |

## 7. Numbers to remember

| Item | Rough value |
| --- | --- |
| Round trip to a nearby edge | 5 to 30 ms |
| Cross-continent round trip | 100 to 250 ms |
| Typical static asset hit ratio | 90 to 99% |
| Share of internet traffic delivered by CDNs | The large majority, mostly video |
| Purge propagation | Seconds to a few minutes |
| Large CDN footprint | Hundreds of PoPs in 100+ countries |

## 8. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Private data cached | One user's account page served to others | `Cache-Control: private` or `no-store`; never cache responses that set cookies |
| Cache key too specific | Query strings or `Vary: Cookie` make every request unique; hit ratio near zero | Normalise the cache key; ignore tracking parameters |
| Purge storm | A global purge sends every request to the origin at once | Versioned URLs; origin shield; purge by tag instead of everything |
| Origin outage | Misses fail | Serve stale on error; replicate the origin across regions |
| Long tail content | Rare files are always misses at the edge | Origin shield; accept it; push the predictable popular items |

## 9. In the interview

**When to bring it up:** whenever the design serves images, video, files or a web front end to users spread over many regions, or when read traffic is far higher than the origin should handle.

**30-second explanation:** "All media goes to object storage and is served through a CDN with an origin shield. Files are immutable with content-hashed names, so they're cached for a year and never purged. HTML is cached for 60 seconds with stale-while-revalidate. Private videos use signed URLs that expire in an hour, checked at the edge. That keeps most traffic off our servers and puts content within about 20 ms of users."

**Follow-ups interviewers ask:**

- How do you update a cached file? (Versioned names; purge only for fixed URLs.)
- How do you protect paid content? (Signed URLs or signed cookies with short expiry.)
- What is your origin load at a 95% hit ratio? (5% of requests, plus revalidations; size the origin and shield for a cold cache too.)

## 10. Practice

<details><summary>Q1. You deploy a new version of your site, but some users get the new HTML with the old JavaScript and the page breaks. Why, and how do you prevent it?</summary>

The HTML and the script are cached separately with different ages, so an edge or browser can have the new HTML pointing to `app.js` while its cached `app.js` is still the old file (or the reverse). Use content-hashed file names: the new HTML points to `app.9b2e.js`, a URL no cache has seen, so it must fetch the matching new file. Keep old files available for a while so pages still loaded with the old HTML keep working.

</details>

<details><summary>Q2. A video platform's CDN bill is huge and the hit ratio is only 60%. Where do you look?</summary>

Check the cache key first: session ids, tracking parameters or signed-URL tokens inside the key make each request unique. Move the signature to a part the CDN strips before caching, or use signed cookies. Check TTLs and `Cache-Control` from the origin (segments should be immutable and cached for a long time). Add an origin shield to raise the combined hit ratio. Finally, look at the content mix: a long tail of rarely watched videos will always miss, so the fix there is cheaper storage at the origin, not the CDN.

</details>

## 11. Related

- Concepts: [Caching patterns](caching.md), [Proxy and reverse proxy](proxies.md), [Load balancing](load-balancing.md), [Network protocols](../01-foundations/network-protocols.md), multi-region design
- Problems: video streaming, image hosting, news feed, file sharing, [URL shortener](../../problems/arch25/url-shortener.md)

## References

- MDN Web Docs, "HTTP caching". https://developer.mozilla.org/en-US/docs/Web/HTTP/Caching
- Cloudflare Learning Center, "What is a CDN?". https://www.cloudflare.com/learning/cdn/what-is-a-cdn/
- AWS documentation, "Using Amazon CloudFront Origin Shield". https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/origin-shield.html
- RFC 5861, "HTTP Cache-Control Extensions for Stale Content". https://www.rfc-editor.org/rfc/rfc5861
- Nygren, Sitaraman and Sun, "The Akamai Network: A Platform for High-Performance Internet Applications", ACM SIGOPS 2010. https://dl.acm.org/doi/10.1145/1842733.1842736
