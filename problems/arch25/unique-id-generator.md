# Design a unique ID generator

> Tier: Arch 25 · Difficulty: easy to medium · Concepts: [consensus and coordination](../../concepts/03-distributing-data/consensus.md), [indexing](../../concepts/02-databases/indexing.md), [sharding](../../concepts/03-distributing-data/sharding.md), [estimation](../../concepts/01-foundations/estimation.md)

**In one line:** hand out IDs that are unique across many machines, fast enough that creating an object never waits on a central service, ideally 64-bit and roughly ordered by time.

Interviewers use it to check how you reason about coordination, clocks and bit budgets. The answer is short; the depth is in failure cases.

<!-- anim: id-snowflake -->

## 1. Clarify requirements

**Functional**

- Generate IDs for new objects (tweets, orders, messages).
- IDs are unique forever, across all machines and data centres.
- IDs fit in 64 bits (so they're compact in indexes and in JSON as strings).
- IDs are roughly sortable by creation time (k-sorted): newer IDs are larger, within a few milliseconds.

**Non-functional**

- At least 10,000 IDs per second per machine; 1 million per second overall.
- Generation in microseconds, with no network call on the hot path.
- No single point of failure.
- Hard to guess the total volume from IDs is nice to have, not required.

**Out of scope:** human-friendly codes (that is the URL shortener problem), globally gapless sequences.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Peak rate | Given | 1M IDs per second |
| Per millisecond | 1M / 1,000 | 1,000 IDs per ms across the fleet |
| Machines | Say 200 generators | 5 IDs per ms each on average, peaks of perhaps 100 |
| Sequence bits needed | 2^12 = 4,096 per ms per machine | 12 bits is plenty |
| Machine bits | 2^10 = 1,024 machines | 10 bits covers growth |
| Timestamp bits | 64 − 1 − 10 − 12 = 41 bits of ms | 2^41 ms ≈ 69.7 years from a custom epoch |

Conclusion: a Snowflake-style layout fits comfortably; the remaining questions are machine id assignment and clock safety.

## 3. API design

Usually a library inside each service, sometimes a small service:

```text
id = idgen.next()                        // in-process, ~100 ns
ids = idgen.nextBatch(100)

# If deployed as a service (gRPC)
rpc NextIds(NextIdsRequest{count: 100}) returns (NextIdsResponse{ids: [...]})
```

A library is preferred: no network hop, no extra service to keep up. The library still needs a machine id at start-up, which is the only coordination.

## 4. Data model

```mermaid
erDiagram
    WORKER_LEASE {
        int machine_id PK "0 to 1023"
        string host "pod or host name"
        timestamp lease_expires "renewed every 10 s"
        bigint last_timestamp_ms "persisted for clock safety"
    }
```

The only stored state is which machine ids are in use. It lives in a coordination service (ZooKeeper, etcd) or a strongly consistent table. IDs themselves are not stored by the generator.

## 5. High-level design

```mermaid
flowchart TB
    subgraph S1[Service instance A]
      APP1[App code]:::svc --> G1[ID library<br/>machine 17, seq, last_ms]:::svc
    end
    subgraph S2[Service instance B]
      APP2[App code]:::svc --> G2[ID library<br/>machine 18]:::svc
    end
    G1 -.lease machine id at start, renew.-> ZK[(etcd or ZooKeeper<br/>machine id leases)]:::db
    G2 -.lease.-> ZK
    G1 -.clock.-> NTP[NTP with slewing]:::edge
    G2 -.clock.-> NTP
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Generate path (animated)

<!-- anim: id-approaches -->

```mermaid
sequenceDiagram
    participant A as App
    participant L as ID library
    A->>L: next()
    L->>L: now = current ms since epoch
    alt now == last_ms
        L->>L: seq = seq + 1
        opt seq overflowed 4096
            L->>L: spin until the next millisecond
        end
    else now > last_ms
        L->>L: seq = 0, last_ms = now
    else now < last_ms (clock went back)
        L->>L: wait if under 5 ms, else throw and alert
    end
    L-->>A: (now << 22) | (machine << 12) | seq
```

### Start-up path

1. On start, the library asks etcd for a free machine id with a lease (time-to-live of, say, 30 seconds) and renews it every 10 seconds.
2. If it can't renew (network partition), it stops generating before the lease expires, so another instance can't take the same id while this one still uses it.
3. On restart it waits until the clock is past the last timestamp it persisted, so a restart with a slightly behind clock can't reuse timestamps.

## 6. Deep dives

### Deep dive 1: the options

| Approach | Size | Ordered | Coordination | Weaknesses |
| --- | --- | --- | --- | --- |
| Database auto-increment | 64 bit | Yes | Every insert | One write bottleneck; hard to shard; reveals volume |
| Multi-master with step (server k of n issues k, k + n, k + 2n) | 64 bit | Roughly | At setup | Adding servers changes the step; ordering across servers is loose |
| Ticket server (Flickr) | 64 bit | Yes | Every ID (or every block) | Central dependency; mitigate with two servers and blocks |
| UUID v4 | 128 bit | No | None | Big; random keys fragment B-tree indexes |
| UUID v7 / ULID | 128 bit | Yes (time first) | None | Still 128 bits |
| Snowflake (chosen) | 64 bit | Roughly | Machine id only | Depends on clocks; machine id management |

### Deep dive 2: clocks

- NTP can step the clock backwards after a correction or a leap second. If the generator uses the new, smaller time, it can repeat an earlier (time, sequence) pair and create a duplicate.
- Defences: keep `last_ms` and never go below it; wait out small backward jumps; refuse and alert for large ones; configure NTP to slew (slow the clock gradually) instead of stepping; persist `last_ms` across restarts.
- Ordering is only "roughly by time": two machines' clocks differ by a few ms, so IDs from different machines can be slightly out of order. That's fine for feeds and pagination, not for strict global ordering (which needs a single sequencer or consensus).

### Deep dive 3: bit budget choices

Use the simulator at the top to move bits between fields:

- More timestamp bits: longer lifetime. Pick a custom epoch (the year the system launched) so the 69 years start now, not in 1970.
- More machine bits: more generators. Kubernetes pods come and go, so leases reuse ids instead of using pod numbers directly.
- Fewer sequence bits: fewer IDs per millisecond per machine. At overflow, wait for the next millisecond.
- Some designs add a data centre field (5 bits) and a smaller machine field (5 bits), like the original Twitter layout.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> D1[(Postgres sequence)]:::db
    end
    subgraph X100[100x]
      A2[Hundreds of app instances<br/>with Snowflake library]:::svc -.leases only.-> E2[(etcd cluster)]:::db
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Database sequence | Thousands of inserts per second, sharded data | Generate IDs in the application |
| Sequence overflow | Over 4,096 IDs in one ms on one machine | Wait a ms, or give more bits to sequence, or add machines |
| Machine id exhaustion | Over 1,024 live generators | More machine bits, fewer timestamp bits |
| Clock problems | NTP steps | last_ms guard, slewing, alerts |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| 64-bit Snowflake layout | UUID v4 | Half the size, time-ordered, index friendly |
| Library, not a service | Central ID service | No network hop, no new single point of failure |
| Leased machine ids from etcd | Static config | Works with autoscaling, prevents duplicates after restarts |
| Wait or fail on clock going back | Ignore it | Duplicates are worse than a brief pause |

## 9. Senior signals

- Derives the bit layout from rates and lifetime instead of reciting 41/10/12.
- Raises clock skew and clock going backwards without being asked, with concrete defences.
- Handles machine id assignment for autoscaled fleets with leases.
- Explains why random UUIDs hurt B-tree indexes and when UUID v7 is a fine choice.
- Is honest that ordering is approximate across machines.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify size, ordering, rate, availability |
| 5 to 10 | Estimate rates; derive bit budget |
| 10 to 20 | Compare approaches; choose Snowflake |
| 20 to 30 | Machine id leasing and start-up |
| 30 to 40 | Clock issues and sequence overflow |
| 40 to 45 | Summary, multi-region (data centre bits), trade-offs |

**Common mistakes:** using the database auto-increment at scale; random UUIDs as primary keys without noting index cost; ignoring clocks; hard-coding machine ids in an autoscaled fleet.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | None | Uniqueness only | Size, ordering, rate, availability |
| Options | One | Two compared | Four or more with trade-offs |
| Bit budget | Recited | Explained | Derived from rate and lifetime |
| Machine ids | Ignored | Static config | Leases with safe expiry |
| Clocks | Ignored | Mentioned | Backward jumps handled, slewing, persisted last time |
| Overflow | Ignored | Mentioned | Wait for next ms, sizing |
| Storage impact | Ignored | Mentioned | Index locality, 64 vs 128 bits |

## 12. Concepts used

- [Consensus and coordination](../../concepts/03-distributing-data/consensus.md) (leases)
- [Indexing and query optimization](../../concepts/02-databases/indexing.md) (why ordered keys matter)
- [Sharding and partitioning](../../concepts/03-distributing-data/sharding.md)
- [Back-of-the-envelope estimation](../../concepts/01-foundations/estimation.md)

## References

- Twitter Engineering, "Announcing Snowflake", 2010. https://blog.x.com/engineering/en_us/a/2010/announcing-snowflake
- Flickr Code, "Ticket Servers: Distributed Unique Primary Keys on the Cheap", 2010. https://code.flickr.net/2010/02/08/ticket-servers-distributed-unique-primary-keys-on-the-cheap/
- RFC 9562, "Universally Unique IDentifiers (UUIDs)" (includes UUID v7). https://www.rfc-editor.org/rfc/rfc9562
- Instagram Engineering, "Sharding & IDs at Instagram". https://instagram-engineering.com/sharding-ids-at-instagram-1cf5a71e5a5c
