# Security basics for system design

> Module 8: Specialised systems and operations · Depth: standard · Used in: every design; especially payment system, API gateway, file sharing, chat (end-to-end encryption), multi-tenant SaaS

**In one line:** in a system design round, security means knowing who is calling (authentication), what they may do (authorization), protecting data in transit and at rest, limiting abuse, and keeping secrets and blast radius small, and saying so briefly at the right places in the design.

<!-- anim: auth-flow -->

## 1. The problem it solves

Interviewers at product companies increasingly expect candidates to cover security without being asked, the same way they cover scaling. A design that leaks one tenant's files to another, accepts forged tokens, stores passwords in plain text or lets a single client flood the API is not a good design, however well it scales. You don't need to be a security specialist; you need a short, correct checklist and to apply it where it matters.

## 2. Intuition

An office building. The front desk checks your ID (authentication) and gives you a badge. The badge opens only the floors you're allowed on (authorization). Documents travel in sealed envelopes (encryption in transit) and sensitive files sit in locked cabinets (encryption at rest), with keys kept by a key officer, not taped under the desk (secret management). Guards limit how many people can rush in at once (rate limiting), and cameras record who went where (audit logs).

## 3. How it works

### Authentication: who are you?

- **Users:** delegate to an identity provider with OpenID Connect (OAuth 2.0 authorization code flow with PKCE), or implement sign-in with strong password hashing (bcrypt, scrypt or Argon2 with a per-user salt) and multi-factor authentication.
- **Sessions vs tokens:** a server-side session id in an HttpOnly, Secure cookie is simple and revocable. A signed JWT access token can be verified by any service without a lookup, so keep it short-lived (5 to 15 minutes) and pair it with a revocable refresh token.
- **Services:** mutual TLS (each service has a certificate, often managed by a service mesh) or signed service tokens. Never rely on "it's inside the network".
- **Third-party clients:** API keys for identification and quotas, OAuth for acting on a user's behalf.

### Authorization: what may you do?

- **RBAC:** roles (admin, editor, viewer) grant permissions. **ABAC / policy-based:** rules over attributes ("owner of the document, or member of its team"). **Relationship-based** (Google Zanzibar style): permissions from a graph of relationships, used for sharing in Docs-like products.
- Check authorization **in the service that owns the data**, on every request, against the specific object ("may user 7 read order 42?"). The gateway checks the token; it can't know who owns order 42.
- The most common real-world bug is **broken object-level authorization (IDOR):** changing `/orders/42` to `/orders/43` and getting someone else's order.
- **Multi-tenancy:** include the tenant id in every query and every cache key; consider row-level security in the database.

### Protecting data

- **In transit:** TLS 1.2+ everywhere, including between internal services (mTLS). HSTS for browsers.
- **At rest:** disk and database encryption with keys in a key management service (KMS). **Envelope encryption:** data is encrypted with a data key, and the data key is encrypted with a master key held in the KMS or an HSM.
- **Sensitive fields:** tokenise or separately encrypt card numbers, national ids and health data; keep them out of logs.
- **End-to-end encryption** (Signal protocol, as in WhatsApp): only the endpoints hold keys; the server stores ciphertext it cannot read. This limits server-side features like search.
- **Least data:** don't collect or keep what you don't need; define retention and deletion.

### Limiting abuse and blast radius

- **Rate limiting and quotas** per user, IP and API key at the edge; bot detection and CAPTCHAs on sign-up and login; WAF rules for common attacks.
- **Input validation and output encoding:** parameterised queries against SQL injection, output escaping against XSS, size limits on uploads, scanning uploaded files.
- **Secrets management:** credentials in a vault or the cloud's secret manager, injected at runtime, rotated, never in code or images.
- **Least privilege:** each service gets only the permissions it needs; separate accounts or projects per environment.
- **Audit logs:** who did what, when, from where; append-only and tamper-evident for sensitive actions.
- **Presigned URLs** for direct uploads and downloads to object storage, short-lived and scoped to one object.

### Diagram: where security controls sit

```mermaid
flowchart TB
    U[Client]:::client -->|TLS| EDGE[CDN and WAF<br/>DDoS protection, bot rules]:::edge
    EDGE --> GW[API gateway<br/>verify JWT, rate limits, quotas]:::edge
    IDP[Identity provider<br/>OIDC, MFA]:::edge -.public signing keys.-> GW
    GW -->|mTLS, user id and scopes| SVC[Order service<br/>object-level authorization]:::svc
    SVC -->|least-privilege credentials from vault| DB[(Database<br/>encrypted at rest, tenant id on every row)]:::db
    SVC --> KMS[KMS<br/>envelope encryption keys]:::cache
    SVC -.audit events.-> AUD[(Audit log<br/>append-only)]:::db
    VAULT[Secrets manager]:::cache -.short-lived credentials.-> SVC
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 4. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Session cookies vs JWTs | Sessions: instantly revocable, need a session store lookup. JWTs: stateless verification, can't be revoked before expiry (keep them short). |
| Build auth vs use an identity provider | Building gives control but is easy to get wrong; providers give MFA, social login and compliance out of the box. |
| Gateway-only vs per-service checks | Gateway-only is simpler but misses object-level rules; do coarse checks at the gateway and fine-grained checks in each service. |
| Server-side encryption vs end-to-end | Server-side allows search, moderation and recovery; end-to-end gives stronger privacy but limits features and makes key loss permanent. |

## 5. In the interview

**When to bring it up:** briefly at the API design step (auth on every endpoint, rate limits), at the data step (encryption, tenant isolation, PII), and at the end (threats specific to this product). Don't spend more than a few minutes unless the problem is security-centred.

**30-second explanation:** "Users sign in through an OIDC provider; the app gets a 15-minute JWT and a refresh token in an HttpOnly cookie. The gateway verifies tokens and enforces per-user rate limits; each service checks object-level permissions, so you can only read your own orders. Service-to-service traffic uses mTLS from the mesh. Data is encrypted at rest with KMS keys, card numbers are tokenised by the payment provider and never stored, secrets come from the vault, and sensitive actions write to an append-only audit log."

**Follow-ups interviewers ask:**

- How do you log a user out everywhere with JWTs? (Revoke refresh tokens; keep access tokens short; for urgent cases, a small deny list checked at the gateway.)
- How do you stop one tenant seeing another's data? (Tenant id in every query and cache key, row-level security, tests for cross-tenant access.)
- How do you store passwords? (Never yourself if you can avoid it; otherwise Argon2 or bcrypt with salt, plus MFA and breached-password checks.)

## 6. Practice

<details><summary>Q1. In a file-sharing service, files are served from `https://files.example.com/{file_id}`. What security problems might exist, and how do you fix them?</summary>

If file ids are guessable (sequential numbers), anyone can enumerate other users' files: broken object-level authorization. Even with random ids, a leaked link grants access forever. Fix: don't serve files from a public path; the API checks that the user may access the file (owner, shared with them, or a share link that is valid and not expired) and then returns a short-lived presigned URL scoped to that object. Use random, unguessable ids anyway, set `Content-Disposition` and content types carefully to avoid serving active content from your main domain, and scan uploads for malware.

</details>

<details><summary>Q2. A microservice reads its database password from an environment variable baked into its container image. What is wrong, and what would you do instead?</summary>

Anyone with access to the image registry, the build logs, or a copy of the image has the password; rotating it means rebuilding and redeploying everything; and the same password is probably shared across environments. Instead, store it in a secrets manager or vault, grant the service's identity permission to read only its own secret, inject it at runtime (or better, use short-lived database credentials issued per instance), rotate it automatically, and audit access.

</details>

## 7. Related

- Concepts: [API design](../01-foundations/api-design.md), [Proxy and reverse proxy](../04-performance/proxies.md), [Redis patterns (rate limiting)](../04-performance/redis-patterns.md), [Block, file and object storage](../07-storage/storage-types.md), [Observability](observability.md)
- Problems: rate limiter, API gateway, payment system, file sharing service, chat with end-to-end encryption

## References

- OWASP, "API Security Top 10" (2023). https://owasp.org/API-Security/editions/2023/en/0x11-t10/
- OWASP, "Password Storage Cheat Sheet". https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
- IETF RFC 9700, "Best Current Practice for OAuth 2.0 Security". https://www.rfc-editor.org/rfc/rfc9700
- Pang et al., "Zanzibar: Google's Consistent, Global Authorization System", USENIX ATC 2019. https://www.usenix.org/conference/atc19/presentation/pang
- AWS documentation, "AWS KMS concepts: envelope encryption". https://docs.aws.amazon.com/kms/latest/developerguide/kms-cryptography.html#enveloping
