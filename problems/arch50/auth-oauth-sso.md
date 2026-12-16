# Design an authentication service with OAuth and SSO

> Tier: Arch 50 · Difficulty: hard · Concepts: [security basics](../../concepts/08-specialised/security-basics.md), [caching](../../concepts/04-performance/caching.md), [multi-region](../../concepts/08-specialised/multi-region.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [API design](../../concepts/01-foundations/api-design.md)

**In one line:** one place where people sign in (password, passkey, MFA, or their company's identity provider), which then lets them into many apps and APIs without signing in again, and can cut off access fast.

<!-- anim: sso-flow -->

## 1. Clarify requirements

**Functional**

- Sign up and sign in with password + MFA, passkeys, and social login.
- Enterprise SSO: a company's users sign in through their own identity provider (SAML or OpenID Connect) and are provisioned automatically (SCIM).
- Act as an OAuth 2.0 authorisation server and OpenID Connect provider for first-party and third-party apps: authorisation code flow with PKCE, refresh tokens, client credentials for services.
- Sessions, logout (including from all devices), token revocation, account recovery.
- Admin: roles, consent screens, audit log of sign-ins.

**Non-functional**

- Availability above everything else: if auth is down, every product is down (99.99%).
- Login under 300 ms of server time; token validation must add near-zero latency to APIs.
- Security: resist credential stuffing, phishing, token theft; secrets never logged.
- Scale: 100M users, 50M logins a day, 500K API requests per second validating tokens.

**Out of scope:** fine-grained authorisation policies inside each product (mention), billing.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Logins | 50M a day, peaks 5x average | About 3,000 per second at peak |
| Password hashing | Argon2 or bcrypt at about 50 ms CPU each | 150 CPU cores just for hashing at peak |
| Token refreshes | 100M active sessions, access tokens of 10 minutes | Up to 170K refreshes per second if all active; really far fewer |
| Token validation | 500K API calls per second | Must be local (JWT signature check), not a network call |
| Sessions store | 100M sessions × 500 bytes | 50 GB, in a replicated key-value store |
| Attacks | Credential stuffing at 100K attempts per minute | Rate limits per IP, per account, per device |

<!-- anim: sso-tokens -->

## 3. API design

Standard endpoints (OpenID Connect and OAuth 2.0):

```text
GET  /authorize?response_type=code&client_id&redirect_uri&scope=openid profile&state&code_challenge&code_challenge_method=S256
POST /token            grant_type=authorization_code | refresh_token | client_credentials
POST /revoke           token, token_type_hint
POST /introspect       token                      (for opaque tokens; services only)
GET  /userinfo         Bearer access token
GET  /.well-known/openid-configuration
GET  /.well-known/jwks.json                       (public signing keys)
POST /logout           (front-channel and back-channel logout to apps)
```

Own endpoints:

```text
POST /login            {identifier, password | passkey assertion}  -> {mfa_required, challenge_id}
POST /mfa/verify       {challenge_id, otp | webauthn assertion}    -> sets session cookie
POST /enterprise/{org}/saml/acs                                    (SAML assertion consumer)
POST /scim/v2/Users                                                (provisioning from company IdP)
```

## 4. Data model

```mermaid
erDiagram
    USER {
        uuid user_id PK
        string email UK
        string password_hash "Argon2id"
        string status "active, locked, disabled"
        uuid org_id FK
    }
    CREDENTIAL {
        uuid id PK
        uuid user_id FK
        string type "totp, passkey, recovery_code"
        string public_key_or_secret "encrypted"
    }
    CLIENT_APP {
        string client_id PK
        string redirect_uris
        string allowed_scopes
        string secret_hash
        bool first_party
    }
    SESSION {
        string session_id PK "in Redis"
        uuid user_id
        string device
        timestamp expires_at
        int auth_level "password, mfa"
    }
    REFRESH_TOKEN {
        string token_hash PK
        uuid user_id
        string client_id
        string family_id "rotation chain"
        timestamp expires_at
        bool revoked
    }
    SIGNING_KEY {
        string kid PK
        string public_key
        string status "next, active, retired"
    }
    USER ||--o{ CREDENTIAL : has
    USER ||--o{ SESSION : has
    USER ||--o{ REFRESH_TOKEN : granted
    CLIENT_APP ||--o{ REFRESH_TOKEN : for
```

Only hashes of refresh tokens and client secrets are stored, so a database leak can't be replayed. Private signing keys live in a KMS or HSM.

## 5. High-level design

```mermaid
flowchart TB
    U[Browsers and apps]:::client --> EDGE[Edge: WAF, bot defence, rate limits]:::edge
    EDGE --> LOGIN[Login service<br/>passwords, MFA, passkeys]:::svc
    EDGE --> AS[Authorisation server<br/>authorize, token, revoke]:::svc
    LOGIN --> UDB[(Users and credentials<br/>replicated SQL)]:::db
    LOGIN --> RISK[Risk engine<br/>new device, impossible travel]:::svc
    AS --> SS[(Sessions and refresh tokens<br/>Redis + durable store)]:::cache
    AS --> KMS[KMS: signing keys]:::edge
    ENT[Company identity providers]:::client --> FED[Federation<br/>SAML and OIDC]:::svc
    FED --> AS
    API[Product APIs]:::svc --> JW[(JWKS cache)]:::cache
    AS --> EV[[Auth events]]:::queue
    EV --> AUD[(Audit log)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Refresh token rotation

```mermaid
sequenceDiagram
    participant A as App
    participant S as Authorisation server
    participant T as Token store
    A->>S: refresh with token R1
    S->>T: R1 valid and unused?
    T-->>S: yes, family F
    S->>T: mark R1 used, store R2 in family F
    S-->>A: new access token and R2
    Note over A,S: later an attacker replays stolen R1
    A->>S: refresh with R1 again
    S->>T: R1 already used
    S->>T: revoke whole family F
    S-->>A: invalid grant, sign in again
```

1. The browser reaches the login service through edge protections; the login service verifies the password hash and MFA, consulting a risk engine for step-up decisions.
2. On success it creates an IdP session (cookie) and the authorisation server issues a code to the requesting app.
3. The app exchanges the code (with PKCE) for an ID token, a short-lived access token (signed JWT) and a rotating refresh token.
4. Product APIs validate access tokens locally using cached public keys; nothing calls the auth service per request.
5. Failure path: if the auth service is unreachable, already-issued access tokens keep working until expiry; refreshes fail and apps retry with backoff. Stolen refresh tokens are caught by rotation (reuse revokes the family).

## 6. Deep dives

### Deep dive 1: tokens, sessions and revocation

- **Access tokens** are short-lived JWTs (5 to 15 minutes) with audience and scopes. Local validation scales and survives auth outages; the cost is that they can't be recalled before expiry.
- **Refresh tokens** are opaque, stored hashed, rotated on every use, and bound to the client (and, for public clients, to the device with DPoP or similar sender-constrained tokens). Revocation is a database update.
- **High-risk actions** (change payout bank, delete account) re-check freshness: require recent MFA (`auth_time`, `acr` claims) or call introspection.
- **Key rotation:** publish the next key in JWKS before using it, sign with it, keep the old key until all tokens signed with it expire.

### Deep dive 2: protecting the login

<!-- anim: rl-algos -->

- Hash passwords with a memory-hard function (Argon2id) and a per-user salt; check new passwords against breached-password lists.
- Credential stuffing defence: rate limits per IP, per account and per device fingerprint; bot detection; progressive delays rather than hard lockouts (which attackers use to lock out real users).
- Prefer phishing-resistant MFA (passkeys / WebAuthn) over SMS codes.
- Generic error messages ("wrong email or password") and constant-time comparisons avoid leaking which accounts exist.

### Deep dive 3: enterprise SSO and availability

<!-- anim: mr-failover -->

- Federation: map email domains to a company's identity provider; validate SAML assertions (signature, audience, time window, replay) or OIDC ID tokens; create or update users just in time; SCIM keeps users and groups in sync and deprovisions leavers.
- Availability: run active-active in several regions. User and credential data is replicated; sessions and refresh tokens can live in the user's home region with fallbacks. Token validation is already distributed via JWKS.
- Degraded modes: if MFA providers (SMS gateway) fail, offer other factors; if the risk engine times out, apply a default policy rather than failing logins.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App with its own login table]:::svc --> D1[(Users DB)]:::db
    end
    subgraph X100[100x]
      E2[Edge rate limits and bot defence]:::edge --> L2[Login service pool<br/>CPU for hashing]:::svc
      E2 --> S2[Authorisation server pool]:::svc
      S2 --> R2[(Regional session stores)]:::cache
      L2 --> U2[(Users DB, multi-region)]:::db
      P2[Product APIs]:::svc --> J2[(Cached JWKS)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Per-request token checks | Every API call asks auth | JWTs validated locally |
| Password hashing CPU | Login peaks, stuffing attacks | Dedicated pools, rate limits before hashing |
| Session store | 100M sessions | Sharded Redis with durable backing |
| Single region | Regional outage logs everyone out | Active-active regions |
| Revocation latency | Long-lived JWTs | Short lifetimes, rotation, introspection for sensitive APIs |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Short JWT access + opaque refresh | Long-lived JWTs only | Scales and still revocable within minutes |
| Authorisation code + PKCE | Implicit flow | Tokens never in the URL; stolen codes are useless |
| Refresh token rotation | Static refresh tokens | Detects theft |
| Standards (OIDC, SAML, SCIM) | Custom protocols | Works with every company IdP and library |
| Progressive delays | Hard account lockout | Lockouts become a denial-of-service tool |

## 9. Senior signals

- Separates authentication (who) from authorisation (what) and session from tokens.
- Explains why PKCE and the code flow exist.
- Has a clear revocation story with numbers for token lifetimes.
- Designs for auth being a tier-0 dependency: local validation, multi-region, degraded modes.
- Treats credential stuffing and phishing as real threats.
- Knows key rotation via JWKS.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify methods, SSO, apps, scale, availability |
| 5 to 10 | Estimate logins, hashing CPU, validations |
| 10 to 20 | OAuth/OIDC code flow with PKCE, tokens |
| 20 to 28 | Architecture: login, authorisation server, stores, keys |
| 28 to 35 | Revocation, rotation, sessions |
| 35 to 40 | Attacks: stuffing, phishing, MFA |
| 40 to 45 | Enterprise federation, multi-region, trade-offs |

**Common mistakes:** APIs calling the auth server on every request; long-lived JWTs with no revocation plan; implicit flow; storing refresh tokens or secrets in plain text; hard lockouts.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Login | Plus SSO | Plus third-party apps, revocation, MFA, availability |
| Protocol | Custom tokens | OAuth mentioned | Code flow with PKCE, OIDC tokens explained |
| Tokens | One token | Access + refresh | Lifetimes, rotation, sender binding, key rotation |
| Validation at scale | Central check | Cache | Local JWT validation with JWKS |
| Security | Hashing | MFA | Stuffing defence, passkeys, generic errors |
| Federation | Ignored | Social login | SAML/OIDC enterprise SSO + SCIM |
| Availability | Single region | Replicas | Multi-region, degraded modes |

## 12. Concepts used

- [Security basics](../../concepts/08-specialised/security-basics.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [API design](../../concepts/01-foundations/api-design.md)

## References

- IETF RFC 6749, "The OAuth 2.0 Authorization Framework". https://datatracker.ietf.org/doc/html/rfc6749
- IETF RFC 7636, "Proof Key for Code Exchange (PKCE)". https://datatracker.ietf.org/doc/html/rfc7636
- OpenID Foundation, "OpenID Connect Core 1.0". https://openid.net/specs/openid-connect-core-1_0.html
- OWASP, "Credential Stuffing Prevention Cheat Sheet". https://cheatsheetseries.owasp.org/cheatsheets/Credential_Stuffing_Prevention_Cheat_Sheet.html
