# Multi-region and disaster recovery

> Module 8: Specialised systems and operations · Depth: standard · Used in: payment system, global social apps, video streaming, chat, any system with strict availability or data-residency needs

**In one line:** run in more than one geographic region so users get lower latency and the system survives losing a whole data centre, choosing how much data you may lose (RPO) and how fast you must recover (RTO), and paying for it in cost and consistency.

<!-- anim: mr-failover -->

## 1. The problem it solves

Whole regions do fail: power, networking, a bad configuration push, a natural disaster. Even good cloud regions have occasional multi-hour incidents. A single-region system is down for all of that time. Distance also costs latency: users in India served from the US wait 200+ ms per round trip. And some countries require their citizens' data to stay within their borders. Multi-region designs address availability, latency and data residency, but data cannot be in two places at once for free.

## 2. Intuition

A bank with one branch closes when the branch floods. A bank with a backup branch across town (active-passive) can reopen there, after moving staff and the latest records, and a few of the day's transactions may need re-entering. A bank with full branches in several cities (active-active) keeps serving everyone even if one city floods, but the branches must keep each other's ledgers in sync, and two branches must never both approve the same withdrawal from one account.

## 3. How it works

### Two numbers drive every decision

- **RPO (recovery point objective):** how much recent data you can afford to lose. Asynchronous replication with 2 seconds of lag gives an RPO of about 2 seconds. Zero RPO needs synchronous replication across regions.
- **RTO (recovery time objective):** how long until service is restored. Hours for backup and restore, minutes for a warm standby, near zero for active-active.

### Strategies, from cheapest to most resilient

| Strategy | Setup | RPO | RTO | Cost |
| --- | --- | --- | --- | --- |
| Backup and restore | Backups copied to another region; rebuild on disaster | Hours (since last backup) | Hours to days | Lowest |
| Pilot light | Data replicated; minimal core running in region B; scale up on disaster | Seconds to minutes | Tens of minutes | Low |
| Warm standby | Full stack running at small scale in region B | Seconds | Minutes | Medium |
| Active-active | All regions serve live traffic | Seconds (async) to zero (sync) | Near zero | Highest; hardest consistency |

### Data is the hard part

- **Stateless services** are easy: run them everywhere.
- **Single-writer per record:** each user or tenant has a **home region** that takes their writes; other regions hold read replicas. On failure, promote the replica (accepting RPO loss). Avoids write conflicts and is the most common active-active pattern.
- **Multi-writer with conflict resolution:** any region can write any record; conflicts are resolved with last-writer-wins, version vectors or CRDTs (see [Quorums and conflict resolution](../03-distributing-data/quorums.md)). Good for carts, likes, presence; dangerous for balances.
- **Globally consistent databases** (Spanner, CockroachDB, YugabyteDB) replicate with consensus across regions, giving strong consistency and zero RPO, at the price of cross-region round trips on writes (tens to hundreds of ms).
- **Data residency:** partition data by jurisdiction and keep it in-region, with only aggregated or anonymised data crossing borders.

### Traffic routing

- **GeoDNS or latency-based DNS** sends users to the nearest healthy region; health checks remove a failed region. DNS TTLs (30 to 60 seconds) bound how fast clients move.
- **Anycast with a global load balancer** (Cloudflare, Google Cloud, AWS Global Accelerator) moves traffic faster without depending on DNS caches.
- Plan **capacity for failover:** if two regions each run at 70%, losing one sends 140% to the other. Run at about 50% each, or be able to scale quickly, or shed non-critical load.

### Diagram

```mermaid
flowchart TB
    U1[Users in India]:::client --> GLB[Global load balancer<br/>latency routing, health checks]:::edge
    U2[Users in Europe]:::client --> GLB
    GLB --> RA[Region Mumbai<br/>stateless services]:::svc
    GLB --> RB[Region Frankfurt<br/>stateless services]:::svc
    RA --> DA[(DB Mumbai<br/>primary for India-homed users)]:::db
    RB --> DB2[(DB Frankfurt<br/>primary for EU-homed users)]:::db
    DA <-.async replication both ways.-> DB2
    RA --> CA[(Cache)]:::cache
    RB --> CB[(Cache)]:::cache
    DA -.backups.-> S3[(Backups in a third region<br/>immutable)]:::db
    DB2 -.backups.-> S3
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Workflow: regional failover in an active-active setup

1. Health checks and error-rate alarms show Mumbai failing; the global load balancer stops routing new traffic there within a minute.
2. Indian users now reach Frankfurt. For records homed in Mumbai, Frankfurt has async replicas a few seconds behind.
3. Operators (or automation with safeguards) promote Frankfurt's copies of Mumbai-homed data to primary, accepting the few seconds of unreplicated writes (RPO). Some systems instead put those users in read-only mode until Mumbai returns, to avoid any loss.
4. Frankfurt autoscales and sheds low-priority work to absorb double traffic.
5. When Mumbai recovers, it resyncs from Frankfurt, any conflicting writes are reconciled, and home regions move back gradually.

## 4. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Active-passive vs active-active | Passive: simpler, cheaper, slower recovery that may not work when needed. Active: always exercised, fast, complex data story. |
| Async vs sync cross-region replication | Async: fast writes, RPO above zero. Sync: zero RPO, every write pays cross-region latency. |
| Home region per user vs any-region writes | Home region avoids conflicts but adds latency for travelling users; any-region needs conflict-tolerant data. |
| Automated vs manual failover | Automated is fast but risks flapping and split brain on partial failures; many teams automate detection and keep a human approval for database promotion. |

## 5. In the interview

**When to bring it up:** when the requirements mention global users, very high availability (99.99%), disaster recovery, or data residency. Start by stating the RPO and RTO you're designing for; that frames every later choice.

**30-second explanation:** "Target RTO 5 minutes, RPO under 5 seconds. We run active-active in two regions behind a global load balancer. Services are stateless. Each user has a home region for writes; data replicates asynchronously to the other region. On a regional failure we route everyone to the survivor, promote the replicas of the failed region's users, and accept a few seconds of possible loss. Each region runs at about 50% so it can take the full load. We rehearse failover every quarter."

**Follow-ups interviewers ask:**

- What happens to writes in flight when a region dies? (Lost up to the replication lag; idempotent client retries re-create some; reconcile on recovery.)
- How do you avoid split brain? (Single writer per record, fencing, a consensus-based control plane, or a human gate for promotion.)
- How do you test it? (Game days, chaos experiments, regular planned failovers.)

## 6. Practice

<details><summary>Q1. A payments company needs zero data loss on a regional failure. What changes compared with a social app?</summary>

Zero RPO rules out asynchronous replication for the ledger. Use synchronous replication across at least two regions (or three for a consensus quorum), for example with Spanner, CockroachDB, or a quorum-replicated log. Every commit then waits for a cross-region round trip (tens of ms), so keep the strongly consistent part small (the ledger and payment state) and let everything else (history views, notifications, analytics) replicate asynchronously. A social app can accept a few seconds of lost likes or posts and stay on async replication for speed and cost.

</details>

<details><summary>Q2. Two regions each run at 75% CPU on a normal day. What happens on failover, and what do you do about it?</summary>

The surviving region receives both regions' traffic, which is 150% of its capacity, so latency climbs and it may fall over too, turning a regional outage into a global one. Options: run each region at or below 50% in normal times (expensive), make sure autoscaling can add capacity within minutes and that quotas allow it, pre-plan load shedding for non-critical features, and use a third region so each survivor takes only a share of the failed region's load.

</details>

## 7. Related

- Concepts: [Replication](../03-distributing-data/replication.md), [CAP and consistency](../03-distributing-data/cap-consistency.md), [Consensus](../03-distributing-data/consensus.md), [Quorums and conflict resolution](../03-distributing-data/quorums.md), [CDN and edge delivery](../04-performance/cdn.md), [Load balancing](../04-performance/load-balancing.md)
- Problems: payment system, global chat, video streaming, social network

## References

- AWS Whitepaper, "Disaster Recovery of Workloads on AWS: Recovery in the Cloud". https://docs.aws.amazon.com/whitepapers/latest/disaster-recovery-workloads-on-aws/disaster-recovery-options-in-the-cloud.html
- Corbett et al., "Spanner: Google's Globally-Distributed Database", OSDI 2012. https://research.google/pubs/spanner-googles-globally-distributed-database-2/
- Netflix Tech Blog, "Active-Active for Multi-Regional Resiliency". https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b
- Google SRE Book, chapter 26, "Data Integrity: What You Read Is What You Wrote". https://sre.google/sre-book/data-integrity/
