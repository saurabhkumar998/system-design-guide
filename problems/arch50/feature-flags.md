# Design a feature flag service

> Tier: Arch 50 · Difficulty: medium · Concepts: [caching](../../concepts/04-performance/caching.md), [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md), [observability](../../concepts/08-specialised/observability.md), [multi-region](../../concepts/08-specialised/multi-region.md)

**In one line:** let teams turn features on and off, roll them out gradually to a percentage of users or to chosen groups, and kill them instantly, without deploying code.

<!-- anim: ff-rollout -->

## 1. Clarify requirements

**Functional**

- Create flags (boolean or multi-variant) per environment (dev, staging, production).
- Targeting rules: specific users, segments (country, plan, employees), percentage rollouts, in order of priority.
- Evaluate a flag for a user in server code, web and mobile apps.
- Change propagation to all running apps within seconds; kill switch.
- Audit log, approvals for production changes, scheduled changes.
- Exposure events for experiments and debugging ("who saw variant B").

**Non-functional**

- Evaluation must be extremely fast (microseconds) and must never take an app down.
- Updates visible everywhere within a few seconds.
- 10,000 services and millions of client devices.
- Consistent bucketing: a user sees the same variant across requests and devices.

**Out of scope:** experiment statistics (see [A/B testing platform](a-b-testing-platform.md)), remote config of large blobs.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Flags | 300 teams × 50 flags | 15,000 flags, about 5 MB of rules per environment |
| Evaluations | 2M requests per second × 10 flags | 20M evaluations per second: must be local, not network calls |
| Server SDK connections | 50,000 service instances | 50,000 streaming connections |
| Client devices | 20M daily active devices | Evaluated server-side, results cached on device |
| Flag changes | A few hundred per day | Tiny write load; this is a read and fan-out problem |
| Exposure events | Sampled or deduplicated per user per flag per day | Millions per minute into the analytics pipeline |

<!-- anim: est-calc -->

## 3. API design

```text
Admin:
POST  /projects/{p}/flags                {key: "new-checkout", variants: [on, off], default: off}
PATCH /projects/{p}/envs/prod/flags/new-checkout
      {rules: [{if: segment=employees, serve: on}, {rollout: {on: 20, off: 80}, by: user_id}], version: 41}
      -> 200 {version: 42}     | 409 version conflict
SDK (server):
GET   /sdk/rules?env=prod      -> {version, flags: {...}, segments: {...}}     (initial download)
GET   /sdk/stream?env=prod     (server-sent events: ruleset changes)
SDK (client):
POST  /client/evaluate         {user context} -> {flags: {new-checkout: on, ...}, version}
In code:
flags.variant("new-checkout", user, default = "off")
```

## 4. Data model

```mermaid
erDiagram
    FLAG {
        string flag_key PK
        string project PK
        string type "boolean, multivariate"
        string owner_team
        timestamp expires_at "cleanup reminder"
    }
    FLAG_ENV_CONFIG {
        string flag_key PK
        string env PK
        bool enabled
        string rules "ordered JSON"
        string default_variant
        int version
    }
    SEGMENT {
        string segment_key PK
        string rules "country = IN, plan = pro"
        string explicit_user_ids
    }
    AUDIT_LOG {
        bigint id PK
        string flag_key
        string env
        string actor
        string diff
        timestamp at
    }
    FLAG ||--o{ FLAG_ENV_CONFIG : "configured per env"
    FLAG_ENV_CONFIG }o--o{ SEGMENT : references
    FLAG_ENV_CONFIG ||--o{ AUDIT_LOG : records
```

## 5. High-level design

```mermaid
flowchart TB
    UI[Flag console and API]:::client --> FS[Flag service<br/>validation, approvals, audit]:::svc
    FS --> DB[(Flag DB<br/>versioned configs)]:::db
    FS --> PUB[[Change stream]]:::queue
    PUB --> R1[Streaming relays<br/>per region]:::edge
    R1 --> SDK1[Server SDKs<br/>rules in memory]:::svc
    R1 --> CE[Client evaluation edge]:::svc
    CE --> MOB[Web and mobile apps]:::client
    DB --> CDN[(CDN: full ruleset snapshot)]:::cache
    CDN --> SDK1
    SDK1 --> EXP[[Exposure events]]:::queue
    EXP --> AN[(Analytics)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ff-flow -->

### Startup and evaluation in a service

```mermaid
sequenceDiagram
    participant S as Service SDK
    participant C as CDN snapshot
    participant R as Streaming relay
    participant F as Flag service
    S->>C: GET ruleset (on start)
    C-->>S: version 41, all flags
    S->>R: open stream from version 41
    F->>R: version 42 published
    R-->>S: version 42 diff
    S->>S: evaluate locally for each request
    S-->>S: queue exposure event (deduplicated)
```

1. On startup an SDK downloads the full ruleset from a CDN-cached snapshot, so thousands of instances starting at once don't hit the flag service.
2. It then opens a streaming connection to a regional relay and receives changes as they happen.
3. Each evaluation is local: walk the rules in order, compute the user's bucket by hashing, return a variant.
4. Exposure events are batched and sent asynchronously.
5. Failure path: if the stream drops, the SDK keeps the last ruleset and reconnects with backoff, polling as a fallback; if it never got rules, it uses the default value given in code. Flags fail safe, never fail the request.

## 6. Deep dives

### Deep dive 1: evaluation semantics and consistent bucketing

- Rules are evaluated top to bottom; the first match wins. Typical order: individual overrides, segments, percentage rollout, default.
- Bucket = hash(flag key + salt + user id) mod 10,000. Including the flag key makes different flags pick different early users, so the same 1% of users aren't always the guinea pigs. Raising the percentage only adds users.
- For logged-out users, bucket by a stable device or anonymous id, and decide what happens at login (keep the anonymous bucket for the session).
- Prerequisite flags (flag B only if flag A is on) are allowed but must not form cycles; the service validates this on save.

### Deep dive 2: fast, safe propagation

<!-- anim: rt-compare -->

- Server-sent events over HTTP are enough: changes are rare and one-directional. Relays per region fan out from a change stream, so the core service handles few connections.
- Every ruleset has a version. SDKs ignore older versions and can request a full resync if they detect a gap.
- Client apps get evaluated results, not rules: rules may contain user lists and internal segment logic that shouldn't be shipped to devices. Mobile apps cache results and refresh on app start and via push.
- Consistency: different instances can briefly disagree for a second after a change. That's acceptable for flags; for experiments, the exposure event records which version the user actually got.

### Deep dive 3: governance and flag debt

<!-- anim: cache-aside-read -->

- Production changes need approval for sensitive flags, and every change is audited with who, what and why.
- Scheduled changes ("50% at 10:00, 100% tomorrow") and automatic rollback when an alert linked to the flag fires.
- Flags are temporary by default: each has an owner and expiry date; stale flags (100% on for 30 days, not evaluated for 7 days) are reported for removal from code. Old flags are a real source of outages.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      S1[Services]:::svc -->|HTTP call per evaluation| F1[Flag service]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      S2[Services with local rules]:::svc --> R2[Regional relays]:::edge
      R2 --> P2[[Change stream]]:::queue --> F2[Flag service]:::svc --> D2[(DB)]:::db
      S2 --> C2[(CDN ruleset snapshots)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Remote evaluation | Millions of checks per second | Local evaluation in SDKs |
| Thundering herd on deploy | Thousands of instances start together | Ruleset snapshot on a CDN |
| Connection count | Tens of thousands of streams | Regional relays |
| Huge segments | Lists of millions of user ids | Store segments server-side, evaluate on the edge, or use Bloom filters in SDKs |
| Exposure event volume | Every evaluation | Deduplicate per user per flag per period |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Local evaluation | Network call per check | Speed and resilience |
| Streaming updates | Polling every minute | Seconds to propagate a kill switch |
| Eventual consistency between instances | Strongly consistent reads | A second of disagreement is harmless |
| Server-side evaluation for clients | Ship rules to devices | Privacy and smaller payloads |
| Hash-based bucketing | Random or stored assignments | Sticky without storing per-user state |

## 9. Senior signals

- Moves evaluation into the SDK and explains why.
- Uses hashing with the flag key for sticky, independent bucketing.
- Designs a fail-safe default path for every failure.
- Separates server and client SDK models for privacy.
- Talks about flag debt, auditing and approvals.
- Mentions the startup thundering herd.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify targeting, propagation time, clients |
| 5 to 10 | Estimate evaluations vs changes |
| 10 to 15 | Data model: flags, env configs, rules, segments |
| 15 to 25 | Architecture: service, store, stream, relays, SDKs |
| 25 to 32 | Evaluation and bucketing |
| 32 to 40 | Failure behaviour, client SDKs |
| 40 to 45 | Governance, flag debt, trade-offs |

**Common mistakes:** calling the flag service on every request; random bucketing; no default when the service is down; sending all rules to mobile apps.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | On/off | Plus targeting | Plus rollout, kill switch, audit, clients |
| Estimation | None | Flags count | Evaluations vs changes contrast |
| Evaluation | Remote | Cached | Local SDK rules with ordered evaluation |
| Bucketing | Random | Hash user id | Hash with flag key, anonymous users |
| Propagation | Polling | Push | Streaming relays, versions, CDN snapshot |
| Resilience | Ignored | Cache | Last-known rules, code defaults, never fail requests |
| Governance | Ignored | Audit | Approvals, scheduled changes, flag cleanup |

## 12. Concepts used

- [Caching](../../concepts/04-performance/caching.md)
- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md)
- [Observability](../../concepts/08-specialised/observability.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)

## References

- Martin Fowler (Pete Hodgson), "Feature Toggles (aka Feature Flags)". https://martinfowler.com/articles/feature-toggles.html
- OpenFeature specification, "Flag evaluation API". https://openfeature.dev/specification/sections/flag-evaluation
- MDN, "Using server-sent events". https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events
