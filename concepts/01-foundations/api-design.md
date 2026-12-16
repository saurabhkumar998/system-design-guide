# API contract design

> Module 1: Foundations and interview method · Depth: standard · Used in: every problem's "API design" section; especially payment gateway, API gateway, news feed, rate limiter

**In one line:** an API is a promise to clients you do not control, so design it around resources and use cases, make retries safe, page through lists with cursors, and plan how it will change.

## 1. The problem it solves

In an interview, the API is where vague requirements become concrete. "Users can post and see a feed" becomes `POST /v1/posts` and `GET /v1/feed?cursor=…`, and those shapes decide the data model and the hard parts. In real systems, an API is very hard to change once mobile apps and partners depend on it, so mistakes like non-idempotent payments or offset pagination on a live feed last for years.

## 2. Intuition

An API is like a restaurant menu. The kitchen can change completely, but the menu items, their names and what you get when you order must stay stable, or regulars are upset. A good menu is organised by what customers want, not by kitchen stations. And if a waiter is unsure whether your order went through, ordering again must not get you two meals: that is idempotency.

## 3. How it works

### Pick a style

| Style | Shape | Strengths | Weaknesses | Typical use |
| --- | --- | --- | --- | --- |
| REST | Resources and HTTP verbs: `GET /users/42` | Simple, cacheable, universal tooling | Over- or under-fetching; many round trips for complex screens | Public and mobile APIs |
| gRPC | Typed methods: `GetUser(UserRequest)` | Compact, fast, generated clients, streaming | Not native in browsers; harder to inspect | Service-to-service |
| GraphQL | One endpoint; client sends a query for exactly the fields it wants | One round trip per screen; strong typing | Caching, rate limiting and query cost control are harder | Rich front ends with many views |
| Async events | Publish `OrderPlaced` to a topic | Decouples producers from consumers | Harder to trace and to evolve | Integrations between services |

In an interview, REST is the default for client-facing APIs. Mention gRPC for internal hot paths.

### REST conventions worth knowing

| Action | Method and path | Success code | Idempotent? |
| --- | --- | --- | --- |
| Create | `POST /v1/orders` | 201 Created, `Location` header | No, unless you add an idempotency key |
| Read one | `GET /v1/orders/{id}` | 200 | Yes |
| List | `GET /v1/orders?status=open&limit=20&cursor=…` | 200 | Yes |
| Replace | `PUT /v1/orders/{id}` | 200 or 204 | Yes |
| Partial update | `PATCH /v1/orders/{id}` | 200 | Not necessarily |
| Delete | `DELETE /v1/orders/{id}` | 204 | Yes |
| Action that is not CRUD | `POST /v1/orders/{id}/cancel` | 200 or 202 | Make it idempotent |

Error codes that come up a lot: 400 (bad input), 401 (not authenticated), 403 (not allowed), 404, 409 (conflict, such as a taken username or a version mismatch), 422 (valid syntax but invalid content), 429 (rate limited, with `Retry-After`), 503 (temporarily unavailable). Return a consistent error body, such as `{ "error": { "code": "card_declined", "message": "…" } }`.

### Idempotency: making retries safe

Networks fail after a request has been processed but before the response arrives. The client cannot tell, so it must retry, and a retry of a non-idempotent operation (a payment, an order) duplicates it. The fix: the client generates a unique `Idempotency-Key` per logical operation; the server stores the key with the result in the same transaction as the operation, and replays the stored result for any repeat.

<!-- anim: idempotent-retry -->

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant D as Database
    C->>A: POST /v1/payments (Idempotency-Key: 7f3a)
    A->>D: SELECT response FROM idempotency_keys WHERE key = '7f3a'
    alt key not found
        A->>D: one transaction: insert payment, insert key 7f3a with response
        A-->>C: 201 Created
    else key found, same request body
        A-->>C: stored response (no new payment)
    else key found, different body
        A-->>C: 422 key reused for a different request
    else key found, first request still running
        A-->>C: 409 retry later
    end
```

Details interviewers like: keys expire after a period (Stripe keeps them about 24 hours); the key is scoped to the account; the stored request is compared so a reused key with a different body is rejected.

### Pagination: offset vs cursor

Offset pagination (`?offset=40&limit=20`) is simple but breaks on data that changes: new items at the top push old ones down, so the next page repeats items, and deep offsets are slow because the database still scans and skips every earlier row. Cursor pagination (`?after=<last id or timestamp>`) asks for "items after this one", which is stable and uses an index directly. Try it:

<!-- anim: pagination-demo -->

| | Offset | Cursor (keyset) |
| --- | --- | --- |
| Request | `?offset=40&limit=20` | `?after=post_812&limit=20` |
| Changing data | Duplicates or skips items | Stable |
| Deep pages | Slow: the database reads and discards `offset` rows | Fast: an index seek to the cursor |
| Jump to page 50 | Easy | Not possible directly |
| Use for | Admin tables, small static lists | Feeds, timelines, any large or live list |

The cursor is usually an opaque, encoded string (for example base64 of `created_at` and `id`, to break ties), so clients cannot depend on its contents and you can change it later.

### Versioning and evolution

- **Add, never remove or rename.** Adding an optional field or a new endpoint is safe. Removing a field, renaming it or changing its type breaks old clients.
- **Version in the path** (`/v1/`) for big breaking changes, or with a date-based header (Stripe pins each account to an API version date). Run old versions until clients move.
- **Clients must ignore unknown fields.** Then the server can add fields without coordination.
- **Deprecate with a timeline:** announce, add a `Deprecation` or `Sunset` header, watch usage, then remove.

### Other parts of the contract

- **Authentication:** OAuth 2.0 access tokens or signed JWTs for users; API keys or mTLS for services.
- **Rate limits:** per key or user, returned as 429 with `Retry-After`, and ideally with headers showing remaining quota.
- **Long-running work:** return `202 Accepted` with a job ID, and let the client poll `GET /v1/jobs/{id}` or receive a webhook.
- **Webhooks:** sign them (HMAC), retry with backoff, and include an event ID so receivers can deduplicate.

## 4. Workflow: designing an API in the interview

1. List the core use cases from the requirements, one line each.
2. Turn each into an endpoint: method, path, key request fields, response shape, main error codes.
3. Mark which calls must be idempotent (anything that creates or charges) and add the key.
4. Use cursor pagination on every list that can grow.
5. Note authentication and rate limiting in one line each.
6. Check the API against the data model: each endpoint should map to an efficient query.

## 5. Numbers to remember

| Item | Typical value |
| --- | --- |
| Page size | 20 to 100 items, with a maximum enforced by the server |
| Idempotency key retention | About 24 hours to a few days |
| Rate limit examples | 100 requests a second per API key; lower for expensive endpoints |
| Timeout for synchronous APIs | A few seconds; anything longer becomes a job |

## 6. Failure modes

| Mistake | Consequence | Fix |
| --- | --- | --- |
| Non-idempotent create on a flaky network | Duplicate orders or charges | Idempotency keys |
| Offset pagination on a live feed | Duplicate and missing items; slow deep pages | Cursor pagination |
| Chatty API (10 calls per screen) | Slow mobile screens | A screen-level endpoint (backend for frontend) or GraphQL |
| Breaking change shipped in place | Old app versions crash | Additive changes; versioning |
| Internal IDs that reveal counts (`/orders/1043`) | Competitors infer your volume; users enumerate others' data | Random or scrambled public IDs and strict authorisation checks |
| No limits on list size | One request returns a million rows | Enforce a maximum page size |

## 7. In the interview

**When to bring it up:** right after estimation, for 3 to 5 minutes. Write the endpoints on the board.

**30-second version:** "Three endpoints. `POST /v1/posts` with an idempotency key returns 201 and the post. `GET /v1/feed?cursor=…&limit=20` returns posts and a next cursor, since the feed changes all the time. `POST /v1/posts/{id}/like` is idempotent per user. All are authenticated with OAuth tokens and rate-limited per user."

**Follow-ups:** How do you stop double-charging on retries? Why cursors? How would you add a field without breaking old apps? How does a client learn a long job is done?

## 8. Practice

<details><summary>Q1. Design the API to book a seat for a concert, where seats are held for 10 minutes before payment.</summary>

`POST /v1/events/{id}/holds` with `{ seat_ids }` and an idempotency key returns 201 with a `hold_id` and `expires_at`, or 409 if a seat is taken. `POST /v1/holds/{hold_id}/purchase` with a payment token and an idempotency key returns 201 with the order, or 410 if the hold expired. `DELETE /v1/holds/{hold_id}` releases early. `GET /v1/events/{id}/seats?section=A` returns availability. The hold is a separate resource with an expiry, which keeps payment from being tied up with seat locking.

</details>

<details><summary>Q2. Your feed uses offset pagination and users report seeing the same post twice when scrolling. Why, and what changes?</summary>

New posts were inserted at the top between page loads, shifting every older post down, so the next offset re-reads items from the previous page. Switch to a cursor: return `next_cursor` encoding the last item's (timestamp, id) and query `WHERE (created_at, id) < (cursor) ORDER BY created_at DESC, id DESC LIMIT 20`, which also uses the index instead of scanning skipped rows.

</details>

## 9. Related

- Concepts: [network protocols](network-protocols.md), [idempotency and exactly-once](../05-async-events/idempotency.md), [the interview method](interview-method.md), security basics
- Problems: [URL shortener](../../problems/arch25/url-shortener.md), payment gateway, news feed, API gateway, rate limiter

## References

- Stripe API reference, "Idempotent requests" and "Pagination". https://docs.stripe.com/api/idempotent_requests
- Google Cloud, "API design guide". https://cloud.google.com/apis/design
- Microsoft, "REST API guidelines". https://github.com/microsoft/api-guidelines
- RFC 9110, HTTP semantics (methods, status codes, idempotency). https://www.rfc-editor.org/rfc/rfc9110
