# Design backup and disaster recovery

> Tier: More problems · Difficulty: medium · Concepts: [multi-region](../../concepts/08-specialised/multi-region.md), [replication](../../concepts/03-distributing-data/replication.md), [write-ahead log](../../concepts/07-storage/wal.md), [storage types](../../concepts/07-storage/storage-types.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** a platform that backs up a company's databases, files and configuration, restores any of them to a point in time, and keeps the business running through a region outage, a bad deploy or ransomware, with recovery targets that are tested, not hoped for.

<!-- anim: dr-rpo -->

## 1. Clarify requirements

**Functional**

- Scheduled and continuous backups of databases (with point-in-time recovery), object storage, file systems, VM disks and infrastructure configuration.
- Restore a whole system, one table, or one file, to any point within retention.
- Cross-region and cross-account copies; immutable retention.
- Failover of critical services to another region; failback afterwards.
- Regular automated restore tests and DR drills with reports.

**Non-functional**

- Tiered targets: tier 1 (payments) RPO under 1 minute, RTO under 15 minutes; tier 3 (internal tools) RPO 24 hours, RTO 24 hours.
- 5 PB of protected data, 2% daily change.
- Backups must survive account compromise and bugs that delete data.
- Cost proportional to tier.

**Out of scope:** application-level redesign for active-active (mention when needed), endpoint laptops.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Daily change | 5 PB × 2% | 100 TB a day of incremental backup |
| Bandwidth | 100 TB over 24 h | About 9 Gbit/s sustained cross-region |
| Retention | 30 daily + 12 monthly incrementals, deduplicated | About 2 to 3x primary size |
| Restore time | 10 TB DB at 1 GB/s | About 3 hours: too slow for tier 1, so tier 1 needs replicas |
| Log shipping | Tier 1 DB WAL 50 MB/s | Continuous to another region |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/policies          {name, tier, schedule, retention, copy_to_regions, immutable_days}
POST /v1/assets/{id}/policy {policy_id}             (attach a DB, bucket, volume)
GET  /v1/assets/{id}/recovery-points  -> [{time, type: full|incremental|log, location}]
POST /v1/restores          {asset_id, point_in_time, target: new_instance|in_place, scope?: table|path}
POST /v1/failovers         {service, from_region, to_region, mode: planned|emergency}
POST /v1/drills            {plan_id, environment: isolated}   -> report with measured RPO and RTO
```

## 4. Data model

```mermaid
erDiagram
    ASSET {
        string asset_id PK
        string kind "postgres, bucket, volume, config"
        string tier
        string region
    }
    POLICY {
        string policy_id PK
        string schedule
        string retention
        int immutable_days
        string copy_regions
    }
    RECOVERY_POINT {
        string rp_id PK
        string asset_id FK
        timestamp point_time
        string type
        string parent_rp "for incrementals"
        string vault_location
        string checksum
    }
    RESTORE_TEST {
        string test_id PK
        string rp_id FK
        bool success
        int measured_rto_s
        timestamp ran_at
    }
    ASSET }o--|| POLICY : "protected by"
    ASSET ||--o{ RECOVERY_POINT : has
    RECOVERY_POINT ||--o{ RESTORE_TEST : "verified by"
```

## 5. High-level design

```mermaid
flowchart TB
    subgraph PR[Primary region]
      APP[Services]:::svc --> DB[(Databases)]:::db
      APP --> OB[(Buckets and volumes)]:::db
      AG[Backup agents<br/>snapshots, WAL shipping]:::svc
    end
    DB --> AG
    OB --> AG
    AG --> V1[(Backup vault<br/>same region, fast restore)]:::db
    V1 --> V2[(Vault in another region and account<br/>immutable, object lock)]:::db
    DB -->|async replication| SR[(Standby DB in DR region)]:::db
    CAT[Backup catalog and scheduler]:::svc --> AG
    TST[Restore test runner]:::svc --> V2
    ORCH[DR orchestrator<br/>runbooks as code]:::svc --> SR
    ORCH --> GTM[Global traffic manager]:::edge
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: dr-flow -->

### Point-in-time restore of a database

```mermaid
sequenceDiagram
    participant O as Operator
    participant C as Catalog
    participant V as Vault
    participant N as New DB instance
    O->>C: restore orders DB to 14:04:30
    C->>C: find last full before 14:04, incrementals, WAL range
    C->>V: fetch full and incrementals
    V-->>N: restore base
    C->>V: fetch WAL segments to 14:04:30
    V-->>N: replay logs, stop at target time
    N-->>O: ready, checksum verified
```

1. Agents take periodic snapshots (full, then incremental by changed blocks) and stream database write-ahead logs continuously.
2. Copies go to a local vault for fast restores and to a vault in another region and another account with write-once retention.
3. The catalog records every recovery point and its chain, so a restore picks the right full, incrementals and log range.
4. Tier 1 services also run a standby in another region via replication, with a DR orchestrator that executes failover runbooks.
5. Restore tests run continuously on a sample of assets in an isolated environment and record measured RTO.
6. Failure path: if the primary account is compromised, the other-account immutable vault cannot be deleted by the attacker; if a backup chain is corrupt (checksum fails), the catalog falls back to the previous full.

## 6. Deep dives

### Deep dive 1: replication is not backup

- Replicas protect against hardware and region loss, but copy deletions, corruption and ransomware instantly.
- Backups give history; point-in-time recovery (snapshot plus logs) restores to just before the mistake.
- Follow a 3-2-1 style rule: several copies, on different media or services, one off-site and immutable.
- Logical backups (dumps) help restore one table across versions; physical backups (blocks) restore fast.

<!-- anim: wal-crash -->

### Deep dive 2: choosing a DR strategy per tier

- Backup and restore: cheapest, hours of RTO.
- Pilot light: data replicated, minimal compute running; scale up on disaster.
- Warm standby: a smaller full copy running; switch traffic and scale.
- Active-active: both regions serve; lowest RTO and RPO, but needs conflict handling or partitioned ownership of data.
- Dependencies count: a tier 1 service is only as recoverable as its least recoverable dependency (DNS, identity, secrets, config).

<!-- anim: mr-failover -->

### Deep dive 3: proving it works

- Automated restore tests: restore samples daily, run integrity checks and a smoke query, record time.
- Game days: fail a region on purpose in a planned window; measure real RTO and RPO; fix runbooks.
- Runbooks as code: failover steps are scripted and versioned; humans make the decision, scripts do the work.
- Monitoring: alert on missed backups, growing replication lag, and recovery points older than the policy allows.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      D1[(DB)]:::db --> N1[Nightly dump to same bucket]:::svc
    end
    subgraph X100[100x]
      D2[(Many databases and stores)]:::db --> A2[Incremental snapshots and WAL shipping]:::svc
      A2 --> V2[(Regional vaults with dedup)]:::db --> I2[(Cross-account immutable vault)]:::db
      T2[Continuous restore tests]:::svc --> I2
      O2[DR orchestrator]:::svc --> R2[(Standby regions for tier 1)]:::db
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Backup window | Full backups of PBs | Incremental by changed blocks, dedup |
| Restore speed | Large databases | Standbys for tier 1, parallel restore, local vaults |
| Cross-region bandwidth | 100 TB a day | Compression, dedup, scheduling |
| Ransomware | Compromised credentials | Separate account, object lock, MFA delete |
| Untested backups | Silent corruption | Daily automated restores with checksums |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Tiered RPO and RTO | Same target for everything | Cost proportional to value |
| Incremental forever with periodic full | Daily fulls | Bandwidth and storage |
| Immutable cross-account copies | Same-account backups | Survive compromise and bugs |
| Human-declared failover, scripted steps | Fully automatic region failover | Avoid flapping and split brain |
| Continuous restore testing | Trust backup job success | Only a restore proves a backup |

## 9. Senior signals

- Defines RPO and RTO per tier and maps them to strategies with costs.
- States that replication is not backup and designs point-in-time recovery.
- Protects backups from the same failure domain and from attackers.
- Considers dependencies (DNS, identity, secrets) in recovery plans.
- Tests restores and runs game days.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify assets, tiers, threats |
| 5 to 10 | Estimate change rate, bandwidth, restore times |
| 10 to 15 | API and data model |
| 15 to 25 | Backup pipeline and vaults |
| 25 to 35 | DR strategies and failover |
| 35 to 45 | Testing, security, trade-offs |

**Common mistakes:** relying only on replicas; backups in the same account and region; no point-in-time recovery; never testing restores; ignoring dependencies like DNS and secrets.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Make backups | Plus restore | Tiered RPO and RTO, threats, drills |
| Backup pipeline | Nightly dumps | Snapshots | Incremental plus WAL, catalog, dedup |
| Isolation | Same place | Other region | Other account, immutable |
| Restore | Whole system | Point in time | PITR plus partial restores, verified |
| DR strategy | None | One strategy | Per tier, with dependencies |
| Testing | None | Occasional | Continuous restores, game days |
| Operations | Ignored | Alerts on failures | Lag, staleness, runbooks as code |

## 12. Concepts used

- [Multi-region](../../concepts/08-specialised/multi-region.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- AWS Whitepaper, "Disaster Recovery of Workloads on AWS: Recovery in the Cloud". https://docs.aws.amazon.com/whitepapers/latest/disaster-recovery-workloads-on-aws/disaster-recovery-workloads-on-aws.html
- PostgreSQL documentation, "Continuous Archiving and Point-in-Time Recovery". https://www.postgresql.org/docs/current/continuous-archiving.html
