# Design a secrets manager and KMS

> Tier: Arch 75 · Difficulty: hard · Concepts: [security basics](../../concepts/08-specialised/security-basics.md), [consensus](../../concepts/03-distributing-data/consensus.md), [replication](../../concepts/03-distributing-data/replication.md), [caching](../../concepts/04-performance/caching.md), [multi-region](../../concepts/08-specialised/multi-region.md)

**In one line:** a key management service that keeps master keys inside hardware security modules and performs encrypt and decrypt for callers, plus a secrets manager on top that stores versioned credentials, controls who may read them, rotates them and audits every access.

<!-- anim: kms-envelope -->

## 1. Clarify requirements

**Functional**

- KMS: create keys, encrypt, decrypt, generate data keys, sign and verify; rotate key versions; disable and schedule deletion.
- Secrets manager: put and get versioned secrets (passwords, API keys, certificates), with labels like current and previous.
- Fine-grained access policy per key and per secret path; workloads authenticate with platform identity, not stored passwords.
- Automatic rotation for database credentials and certificates.
- Tamper-evident audit log of every operation.

**Non-functional**

- Availability is critical: if decrypt fails, every service that depends on it fails. Target 99.99% or better per region.
- Latency: decrypt and get secret under 10 ms at p99 within a region.
- 500K requests per second at peak across the company (mostly reads).
- Master key material never leaves the HSMs in plaintext; durable forever (losing a key means losing all data encrypted with it).

**Out of scope:** user identity provider, application-level encryption libraries (mention client SDKs).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Secret reads | 50K services × 10 reads per second without caching | 500K per second |
| With client caching | 5 minute cache per process | Drops to a few thousand per second |
| KMS decrypts | Data key unwraps for storage systems | Tens of thousands per second |
| HSM throughput | A few thousand symmetric ops per second per HSM | Tens of HSMs per region, or HSM-protected root keys with software key hierarchy |
| Secrets stored | 5M secrets × 10 versions × 4 KB | About 200 GB, small |
| Audit log | 500K events per second × 500 bytes | About 20 TB a day before caching |

The data is tiny; the hard parts are availability, latency and protecting the root of trust.

<!-- anim: latency-ladder -->

## 3. API design

```text
KMS:
POST /keys                         {purpose: encrypt|sign, spec: AES-256}   -> {key_id}
POST /keys/{id}/generate-data-key  {context}            -> {plaintext_dek, wrapped_dek}
POST /keys/{id}/encrypt            {plaintext ≤ 4 KB, context}  -> {ciphertext}
POST /decrypt                      {ciphertext, context}          -> {plaintext}   (key id inside ciphertext)
POST /keys/{id}/rotate
Secrets:
PUT  /secrets/{path}               {value, labels}       -> {version}
GET  /secrets/{path}?version=|label=current
POST /secrets/{path}/rotate
Auth: every call carries a short-lived workload identity token (mTLS or signed JWT).
```

## 4. Data model

```mermaid
erDiagram
    KEY {
        string key_id PK
        string owner
        string purpose
        int primary_version
        string state "enabled, disabled, pending_delete"
    }
    KEY_VERSION {
        string key_id PK
        int version PK
        blob wrapped_material "wrapped by HSM root key"
        timestamp created_at
    }
    SECRET {
        string path PK "team/service/name"
        string kms_key_id FK
        string rotation_policy
    }
    SECRET_VERSION {
        string path PK
        int version PK
        blob ciphertext
        blob wrapped_dek
        string labels "current, previous, pending"
    }
    POLICY {
        string resource PK
        string principal PK
        string actions "decrypt, get, put"
        string conditions
    }
    AUDIT_EVENT {
        string event_id PK
        timestamp at
        string principal
        string action
        string resource
        string result
        string prev_hash "hash chain"
    }
    KEY ||--o{ KEY_VERSION : has
    KEY ||--o{ SECRET : protects
    SECRET ||--o{ SECRET_VERSION : has
```

## 5. High-level design

```mermaid
flowchart TB
    APP[Services with client SDK<br/>local cache]:::client --> GW[Front end<br/>mTLS, authn, rate limits]:::edge
    GW --> AZ[Policy engine]:::svc
    GW --> SM[Secrets service]:::svc
    GW --> KM[KMS service]:::svc
    SM --> SDB[(Secret versions<br/>ciphertext only)]:::db
    SM --> KM
    KM --> KDB[(Key versions<br/>wrapped material, consensus-replicated)]:::db
    KM --> HSM[HSM cluster<br/>holds root keys]:::cache
    ROT[Rotation workers]:::svc --> SM
    ROT --> TGT[(Databases and CAs)]:::db
    GW --> AUD[[Audit stream]]:::queue --> AST[(Append-only audit store)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: kms-flow -->

### Decrypting a stored object

```mermaid
sequenceDiagram
    participant S as Storage service
    participant K as KMS
    participant H as HSM
    S->>S: read object header, wrapped DEK, key id v3
    S->>K: decrypt wrapped DEK, context bucket and object
    K->>K: check policy and context
    K->>H: unwrap key version v3 material
    H-->>K: key handle
    K-->>S: plaintext DEK
    S->>S: decrypt object locally with AES-GCM
```

1. Callers authenticate with short-lived workload identity (mTLS certificates or signed tokens issued by the platform). Policies say which identity may use which key or secret path.
2. For bulk data, callers use envelope encryption: ask the KMS for a data key, encrypt locally, store the wrapped data key next to the ciphertext. The KMS only ever handles 32-byte keys.
3. Key versions are stored wrapped by a root key that lives in the HSMs. KMS nodes load and cache unwrapped key versions in protected memory for a short time, so most operations do not touch the HSM.
4. The secrets service stores only ciphertext and uses the KMS to wrap each secret's data key.
5. Every request writes an audit event to an append-only, hash-chained log.
6. Failure path: if the HSM cluster is unreachable, KMS nodes keep serving from cached key material for a bounded time; if the key metadata store loses quorum, reads of existing keys still work from replicas while key creation pauses.

## 6. Deep dives

### Deep dive 1: the key hierarchy

- Root keys in HSMs (tamper-resistant hardware). Below them, customer master keys (KEKs) stored wrapped by the root. Below them, data keys (DEKs) per object, stored wrapped by the KEK.
- Rotation creates a new KEK version used for new encryptions; old versions stay for decryption. The ciphertext carries the key id and version, so decrypt always knows which to use.
- Re-encryption is cheap because only wrapped DEKs need re-wrapping, never the bulk data.
- Encryption context (for example the bucket and object name) is bound into the authenticated encryption, so a ciphertext moved somewhere else fails to decrypt and the audit log shows what was decrypted.

### Deep dive 2: availability of something everything depends on

- The KMS is a dependency of every storage system, so its outage is a company outage. Run it in every region, cell-based, with no cross-region call on the hot path.
- Key metadata is replicated with consensus (Raft or Paxos) inside a region and copied to other regions; keys are never lost even if a region is.
- Clients cache: secrets in memory for minutes, data keys for the life of a file handle. Caches turn 500K reads per second into a few thousand.
- Deletion is dangerous: deleting a key makes all data encrypted with it unreadable forever, so deletion has a mandatory waiting period (for example 7 to 30 days) during which the key is disabled and any attempted use alerts.

<!-- anim: raft -->

### Deep dive 3: rotation without outages

- Credentials: create a new version as pending, apply it to the target (database user, certificate), test it, then move the current label. Keep the previous version valid for a grace period while clients refresh.
- Two-user pattern for databases: alternate between user A and user B, so there is always one valid credential not being changed.
- Clients must re-fetch on authentication failure, not only on cache expiry, so a rotation never causes a long outage.
- Leaked secret response: rotate immediately, revoke the old version, and use the audit log to see who read it.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Services]:::client --> V1[Single secrets server]:::svc --> D1[(Encrypted DB)]:::db
    end
    subgraph X100[100x]
      A2[Services with SDK caches]:::client --> C2[Regional cells]:::edge
      C2 --> K2[KMS nodes with cached key versions]:::svc --> H2[HSM pool per region]:::cache
      K2 --> R2[(Consensus-replicated key metadata)]:::db
      C2 --> AU2[[Audit stream]]:::queue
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
| HSM throughput | Thousands of ops per second per device | Cache unwrapped KEK versions in KMS nodes; HSM only for the root |
| Read volume | Every request fetching secrets | SDK caching, refresh on auth failure |
| Cross-region latency | Global services | Regional key replicas, no cross-region hot path |
| Noisy tenant | One service hammering decrypt | Per-principal rate limits |
| Audit volume | Every call logged | Stream to cheap append-only storage, sample nothing |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Envelope encryption | KMS encrypts all data | Bandwidth, latency, cheap rotation |
| Cached key material in KMS nodes | HSM call per operation | HSM throughput limits |
| Client-side caching of secrets | Fetch on every use | Availability and latency, at the cost of slower revocation |
| Workload identity | Static bootstrap tokens | Removes the "secret to get secrets" problem |
| Delayed key deletion | Immediate deletion | Prevents irreversible data loss |

## 9. Senior signals

- Explains the key hierarchy and why envelope encryption is used.
- Treats the KMS as a tier-zero dependency: regional cells, caching, no cross-region hot path.
- Solves the bootstrap problem with platform-issued workload identity.
- Uses encryption context and audit logs for accountability.
- Designs rotation with versions, labels and grace periods.
- Guards against irreversible deletion.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify KMS versus secrets manager, scale, compliance |
| 5 to 10 | Estimate reads and HSM limits |
| 10 to 15 | API and data model |
| 15 to 25 | Key hierarchy and envelope encryption |
| 25 to 33 | Authentication, policy, audit |
| 33 to 40 | Availability and rotation |
| 40 to 45 | Scaling, failure modes, trade-offs |

**Common mistakes:** sending bulk data to the KMS; secrets stored in plaintext "because the DB is private"; a long-lived token to fetch secrets; no plan for rotation or deletion; making the KMS a single global service.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store passwords | Plus encryption | Plus policy, rotation, audit, availability |
| Key hierarchy | One key | KEK and data | Root in HSM, KEK versions, DEKs, context |
| Authentication | Static keys | Tokens | Workload identity, mTLS |
| Availability | One server | Replicas | Regional cells, consensus metadata, client caches |
| Rotation | Manual | Scheduled | Versions, labels, grace, two-user pattern |
| Audit | None | Logs | Append-only, tamper-evident, per access |
| Safety | Ignored | Backups | Delayed deletion, disabled-key alerts |

## 12. Concepts used

- [Security basics](../../concepts/08-specialised/security-basics.md)
- [Consensus](../../concepts/03-distributing-data/consensus.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)

## References

- AWS, "AWS Key Management Service cryptographic details". https://docs.aws.amazon.com/kms/latest/cryptographic-details/intro.html
- Google Cloud, "Envelope encryption". https://cloud.google.com/kms/docs/envelope-encryption
- HashiCorp, "Vault architecture". https://developer.hashicorp.com/vault/docs/internals/architecture
