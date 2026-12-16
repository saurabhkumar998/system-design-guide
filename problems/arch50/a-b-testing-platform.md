# Design an A/B testing platform

> Tier: Arch 50 · Difficulty: medium to hard · Concepts: [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [Kafka](../../concepts/05-async-events/kafka.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [caching](../../concepts/04-performance/caching.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** let any team run controlled experiments, assigning users to variants consistently, measuring the effect on many metrics, and telling them honestly whether the change helped.

<!-- anim: ab-calc -->

## 1. Clarify requirements

**Functional**

- Define experiments: eligibility (country, platform, app version), variants and traffic split, primary and guardrail metrics, duration.
- Assign users to variants consistently across sessions and devices.
- Log exposures; compute metrics per variant; show a scorecard with effect sizes and confidence intervals.
- Run many experiments at once without them interfering (layers or mutual exclusion where needed).
- Health checks: sample ratio mismatch, guardrail regressions, auto-stop for severe harm.

**Non-functional**

- Assignment adds no network call to the product path (microseconds).
- Thousands of concurrent experiments; billions of events per day.
- Scorecards refreshed daily (some guardrails near real time).
- Statistically trustworthy defaults (no peeking traps, correct variance for ratio metrics).

**Out of scope:** flag delivery mechanics (shared with [feature flags](feature-flags.md)), multi-armed bandits (mention).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Users | 100M daily active | Every user in about 20 experiments at once |
| Exposure events | 100M users × 20 experiments, deduplicated daily | 2B exposure rows a day |
| Metric events | Product events already collected | 20B events a day in the warehouse |
| Daily computation | 2,000 experiments × 50 metrics | 100K metric computations per day over large joins |
| Sample size | 4% baseline, detect 5% lift | About 150K users per variant (see the calculator) |

<!-- anim: est-calc -->

## 3. API design

```text
Config:
POST /experiments {key, layer, eligibility, variants: [{name: control, weight: 50}, {name: treatment, weight: 50}],
                   primary_metric, guardrails: [latency_p95, crash_rate, revenue], planned_days}
POST /experiments/{key}/start | /stop | /ship {variant}
SDK, in product code:
variant = exp.assign("one-page-checkout", user)        (local, deterministic; logs exposure)
Results:
GET  /experiments/{key}/scorecard?date=2026-12-15
     -> {srm_check, metrics: [{name, control, treatment, delta, ci_low, ci_high, p_value}]}
```

## 4. Data model

```mermaid
erDiagram
    EXPERIMENT {
        string key PK
        string layer
        string salt
        string eligibility
        string variants
        string status
        date start_date
    }
    EXPOSURE {
        string experiment_key PK
        string unit_id PK "user or device"
        string variant
        timestamp first_exposed_at
    }
    METRIC_DEF {
        string metric PK
        string sql "per-user aggregation"
        string type "mean, ratio, percentile"
        string direction
    }
    UNIT_METRIC_DAILY {
        date day PK
        string metric PK
        string unit_id PK
        float value
    }
    SCORECARD {
        string experiment_key PK
        date day PK
        string metric PK
        float delta
        float ci_low
        float ci_high
    }
    EXPERIMENT ||--o{ EXPOSURE : has
    METRIC_DEF ||--o{ UNIT_METRIC_DAILY : computes
    EXPERIMENT ||--o{ SCORECARD : produces
```

## 5. High-level design

```mermaid
flowchart TB
    OWN[Experiment owners]:::client --> CFG[Experiment service<br/>config, review, guardrails]:::svc
    CFG --> CDB[(Config store)]:::db
    CDB --> SDK[SDKs in apps and services<br/>hash-based assignment]:::svc
    SDK --> EXP[[Exposure events]]:::queue
    APP[Product events]:::client --> EVT[[Event pipeline]]:::queue
    EXP --> WH[(Warehouse)]:::db
    EVT --> WH
    WH --> MC[Metric computation<br/>daily per-user aggregates]:::svc
    MC --> ST[Stats engine<br/>CUPED, CIs, SRM]:::svc
    ST --> SC[(Scorecards)]:::db
    SC --> UI[Results UI]:::client
    EVT --> RTG[Real-time guardrails<br/>crashes, errors]:::svc
    RTG --> CFG
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: ab-flow -->

### Daily scorecard computation

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant W as Warehouse
    participant M as Metric jobs
    participant T as Stats engine
    participant C as Scorecards
    S->>M: run for day 2026-12-15
    M->>W: per-user metric values for the day
    M->>W: join with first exposure per experiment
    W-->>M: per-variant sums, sums of squares, counts
    M->>T: aggregates per experiment and metric
    T->>T: SRM test, CUPED adjustment, intervals
    T->>C: write scorecard rows
```

1. Owners define experiments; configs flow to SDKs (often through the same pipeline as feature flags).
2. SDKs assign variants locally: `hash(salt, unit id) mod 1000` mapped to variant ranges, after checking eligibility.
3. Exposure events are logged at the point the user could notice the change.
4. Daily jobs compute per-user metrics once and join them with exposures for every experiment, reducing to sufficient statistics (sums, squares, counts).
5. Failure path: if config can't be fetched, SDKs serve control (the safe default) and don't log exposures; if the pipeline is late, scorecards show their data freshness instead of partial numbers.

## 6. Deep dives

### Deep dive 1: assignment and running many experiments

- Deterministic hashing gives stickiness without storing assignments. Each experiment has its own salt, so assignments in different experiments are independent.
- **Layers:** experiments that touch the same feature go in the same layer, which splits traffic so a user is in at most one of them; experiments in different layers overlap freely. Overlap is fine statistically as long as assignments are independent.
- **Units:** randomise by user for most features; by device for logged-out flows; by cluster (city, seller) when users affect each other (marketplaces, social features), which needs different statistics.

### Deep dive 2: statistics the platform must get right

- **Sample size and duration:** compute up front from baseline, variance and the minimum effect worth detecting; run whole weeks to cover weekly cycles.
- **Peeking:** checking daily and stopping at the first significant result inflates false positives. Either fix the duration or use sequential methods designed for continuous monitoring.
- **Variance reduction (CUPED):** adjust each user's metric using their pre-experiment value. Same accuracy with fewer users.
- **Ratio metrics** (clicks per session) need the delta method, because sessions aren't independent.
- **Multiple metrics:** with 50 metrics some will look significant by chance; separate one primary metric from guardrails and exploratory metrics.

### Deep dive 3: trust checks and scaling the computation

<!-- anim: row-vs-column -->

- **Sample ratio mismatch:** if a 50/50 split arrives as 50.6/49.4 with millions of users, something is broken (a crash, a redirect, logging loss). The platform blocks results until explained.
- **A/A tests** run continuously to confirm the false-positive rate is what it should be.
- **Compute once, reuse:** per-user daily metric tables are computed once and shared by all experiments; each experiment only joins and aggregates. Columnar storage and partitioning by day keep this affordable.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Analyst]:::client --> Q1[Ad hoc SQL per experiment]:::svc --> W1[(Warehouse)]:::db
    end
    subgraph X100[100x]
      S2[SDK assignment, no network]:::svc --> E2[[Exposure stream]]:::queue --> W2[(Columnar warehouse)]:::db
      W2 --> M2[Shared per-user metric tables]:::svc --> T2[Stats engine]:::svc --> C2[(Scorecards)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Ad hoc analysis | Hundreds of experiments | Standard metric definitions and pipelines |
| Join cost | Billions of exposures × events | Per-user daily aggregates, then join |
| Interference | Experiments on the same surface | Layers with exclusive traffic |
| Wrong conclusions | Peeking, many metrics | Platform-enforced statistics and SRM checks |
| Assignment latency | Remote assignment service | Local SDK hashing |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Hash-based assignment | Stored assignment table | No lookups, sticky by construction |
| Log exposure at the change point | Log at app start | Dilution would hide real effects |
| Daily batch scorecards | Real-time for everything | Cheaper; real time only for guardrails |
| Fixed-horizon by default | Free peeking | Correct false-positive rates |
| Shared metric definitions | Each team's own SQL | Consistent, comparable results |

## 9. Senior signals

- Treats statistical correctness as a platform requirement.
- Knows sample size, peeking, CUPED and SRM.
- Explains layers for concurrent experiments.
- Logs exposure at the right point.
- Designs the computation to reuse per-user aggregates.
- Considers interference between users (marketplaces, social).

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify experiment volume, units, metrics, freshness |
| 5 to 10 | Estimate events and sample sizes |
| 10 to 18 | Assignment: hashing, salts, layers, SDKs |
| 18 to 26 | Exposure logging and data pipeline |
| 26 to 35 | Metric computation and stats engine |
| 35 to 40 | Trust checks: SRM, A/A, peeking |
| 40 to 45 | Guardrails, trade-offs |

**Common mistakes:** random assignment per request; logging exposure for everyone at app start; letting owners stop at the first green result; ignoring ratio metric variance.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Split traffic | Plus metrics | Plus guardrails, concurrency, trust checks |
| Assignment | Random | Hash by user | Salts, layers, units, local SDK |
| Exposure | Ignored | Logged | At the right point, deduplicated |
| Pipeline | Ad hoc SQL | Batch jobs | Shared per-user aggregates, sufficient statistics |
| Statistics | p-value only | Confidence intervals | Sample size, peeking, CUPED, delta method |
| Trust | None | A/A | SRM blocking, guardrails, auto-stop |
| Scale | Ignored | Warehouse | Columnar, partitioned, compute once |

## 12. Concepts used

- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Kohavi, Tang, Xu, "Trustworthy Online Controlled Experiments" (book site). https://experimentguide.com/
- Deng et al., "Improving the Sensitivity of Online Controlled Experiments by Utilizing Pre-Experiment Data" (CUPED). https://exp-platform.com/Documents/2013-02-CUPED-ImprovingSensitivityOfControlledExperiments.pdf
- Tang et al., "Overlapping Experiment Infrastructure" (Google). https://research.google/pubs/overlapping-experiment-infrastructure-more-better-faster-experimentation/
