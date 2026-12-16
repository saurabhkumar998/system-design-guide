# Design blob storage (like Amazon S3)

> Tier: Arch 50 · Difficulty: hard · Concepts: [storage types](../../concepts/07-storage/storage-types.md), [distributed file systems](../../concepts/07-storage/distributed-file-systems.md), [RAID and erasure coding](../../concepts/07-storage/raid.md), [sharding](../../concepts/03-distributing-data/sharding.md), [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)

**In one line:** build an object store that keeps trillions of objects from bytes to terabytes, never loses them (eleven nines of durability), serves them over a simple HTTP API at enormous throughput, and costs as little as possible per gigabyte.

<!-- anim: s3-flow -->

## 1. Clarify requirements

**Functional**

- Buckets; `PUT`, `GET` (with byte ranges), `DELETE`, `HEAD`, `LIST` by prefix.
- Objects up to 5 TB through multipart upload; metadata and tags.
- Versioning, lifecycle rules (move to cold tier, expire), access policies and signed URLs.

**Non-functional**

- Durability 99.999999999% per object per year; availability 99.99% for reads.
- Strong read-after-write consistency for new objects, overwrites and deletes.
- Scale: 100 trillion objects, exabytes of data, tens of millions of requests per second.
- Cost: storage efficiency is a primary goal.

**Out of scope:** POSIX file semantics, query-in-place features, the billing system.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Data | 10 EB logical | With 1.5× erasure coding: 15 EB raw |
| Disks | 15 EB ÷ 20 TB per disk | About 750k disks |
| Disk failures | 750k × 1% per year | About 20 failed disks per day: repair is continuous |
| Metadata | 100 trillion objects × 500 B | 50 PB of metadata: itself a huge sharded store |
| Requests | 20M per second at peak | Front ends and metadata sharded by bucket and key prefix |

<!-- anim: s3-ec -->

The numbers show three systems, not one: a request layer, a metadata index and a byte store, each scaled differently.

## 3. API design

```text
PUT    /{bucket}/{key}                 body, Content-MD5, x-amz-meta-*   -> 200 ETag, version-id
GET    /{bucket}/{key}  Range: bytes=0-1048575                           -> bytes
DELETE /{bucket}/{key}                                                   -> delete marker if versioned
GET    /{bucket}?list-type=2&prefix=photos/2026/&continuation-token=…    -> keys, next token
POST   /{bucket}/{key}?uploads                                            -> upload-id
PUT    /{bucket}/{key}?partNumber=3&uploadId=…                            -> part ETag
POST   /{bucket}/{key}?uploadId=…   (complete with part list)
```

Requests are signed (HMAC over method, path, headers and time). Pre-signed URLs let browsers upload or download without credentials.

## 4. Data model

```mermaid
erDiagram
    BUCKET {
        string name PK
        string owner
        string region
        json policy
        bool versioning
    }
    OBJECT_META {
        string bucket PK
        string key PK
        string version_id PK
        bigint size
        string etag
        string storage_class
        json user_metadata
        string placement "list of fragment locations"
        bool delete_marker
    }
    FRAGMENT {
        string fragment_id PK
        string node_id
        string disk_id
        string checksum
    }
    BUCKET ||--o{ OBJECT_META : holds
    OBJECT_META ||--o{ FRAGMENT : stored_as
```

- **Metadata** maps (bucket, key, version) to size, checksums and fragment locations. It is sorted by key within a bucket so `LIST prefix` is a range scan, and sharded by key ranges that split as they grow hot or large.
- **Bytes** are stored as erasure-coded fragments on storage nodes; small objects are packed into larger extents so the per-object overhead stays low.

## 5. High-level design

```mermaid
flowchart TB
    C[Clients and SDKs]:::client --> DNS[DNS + load balancers]:::edge
    DNS --> FE[Front-end fleet<br/>auth, routing, streaming]:::svc
    FE --> IDX[(Metadata index<br/>range-sharded, replicated by consensus)]:::db
    FE --> PL[Placement service<br/>capacity, failure domains]:::svc
    FE --> SN[(Storage nodes<br/>erasure-coded fragments on disks)]:::db
    REP[Repair and scrubbing]:::svc --> SN
    REP --> IDX
    LC[Lifecycle and GC]:::svc --> IDX
    LC --> COLD[(Cold tiers: dense HDD, tape)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### GET path

```mermaid
sequenceDiagram
    participant C as Client
    participant F as Front end
    participant M as Metadata index
    participant S as Storage nodes
    C->>F: GET photos/77.jpg (signed)
    F->>F: verify signature and policy
    F->>M: lookup latest version
    M-->>F: size, etag, fragment locations
    F->>S: read 6 data fragments in parallel
    S-->>F: fragments with checksums
    F->>F: verify, reassemble (decode only if a fragment is missing)
    F-->>C: stream bytes
```

1. Front ends authenticate, authorise and route; they are stateless and scale horizontally.
2. On PUT, bytes are split, erasure coded and written to fragments in separate failure domains; then the metadata entry is committed, which is the moment the object becomes visible.
3. On GET, the front end looks up metadata and reads data fragments in parallel, falling back to parity fragments if one is slow or missing.
4. Background services scrub fragments against checksums, repair lost fragments, apply lifecycle rules and garbage-collect unreferenced data.
5. Failure path: a failed disk or node triggers repair from the remaining fragments; a front-end crash mid-upload leaves no metadata, so the partial data is garbage-collected; metadata shards fail over through consensus.

## 6. Deep dives

### Deep dive 1: durability engineering

<!-- anim: raid-sim -->

- Durability comes from independence plus speed of repair: fragments spread over disks, racks and zones so one event rarely takes out more than one; repair rebuilds quickly so a second and third failure rarely overlap.
- Erasure coding (for example 6 + 3, or wider codes across zones) costs about 1.5× instead of 3× for replication.
- Checksums everywhere (client MD5, fragment checksums, periodic scrubbing) catch silent corruption ("bit rot").
- Operational risks matter as much as hardware: bad deploys and operator mistakes. Staged rollouts and delete protections are part of durability.

### Deep dive 2: the metadata index and consistency

- The index is a sorted, range-partitioned key-value store (each range replicated with consensus), like a giant Bigtable. Ranges split and move as they grow hot.
- Strong read-after-write: the write is acknowledged only after the index commit; reads go through the index's leader (or a lease-holding replica), so a reader never sees an older version after a successful write.
- `LIST` is a range scan; keys with a common prefix are adjacent, so a hot prefix (time-stamped keys) is handled by splitting ranges.

<!-- anim: hash-ring -->

### Deep dive 3: large objects, small objects and cost

- **Multipart upload:** parts upload in parallel and independently retry; completion stitches the part list in metadata, no data copy.
- **Small objects:** packing many into large extents avoids per-file overhead on disks; deletes mark space for later compaction.
- **Tiers:** standard (fast, erasure coded across zones), infrequent access, archive (dense disks or tape, retrieval in hours). Lifecycle rules move data automatically.
- **Throughput:** large GETs read many fragments in parallel from many disks, so aggregate bandwidth scales with the fleet.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::client --> S1[One server with RAID disks and a DB]:::db
    end
    subgraph X100[100x]
      C2[Clients]:::client --> F2[Stateless front ends]:::svc --> M2[(Range-sharded metadata)]:::db
      F2 --> D2[(Hundreds of thousands of disks, EC across zones)]:::db
      R2[Continuous repair, scrubbing, lifecycle]:::svc --> D2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Hot key prefix | Sequential or time-based keys | Automatic range splitting |
| Metadata size | Trillions of objects | Range sharding, compact encoding |
| Repair traffic | Many disk failures | Prioritise objects with fewest surviving fragments, throttle |
| Small-object overhead | Billions of tiny files | Pack into extents |
| Cost per GB | Exabytes | Erasure coding, dense disks, cold tiers |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Separate metadata index and byte store | One system | Different scaling and consistency needs |
| Erasure coding | Triple replication | Half the raw storage for similar durability |
| Commit metadata last | Metadata first | Never expose an object whose bytes aren't durable |
| Range-sharded metadata | Hash-sharded | Efficient prefix listing; split hot ranges |
| Flat namespace | Real directories | Simple, scales; "folders" are prefixes |

## 9. Senior signals

- Splits the system into request, metadata and storage layers with separate numbers.
- Explains durability as independence plus fast repair, with checksums and scrubbing.
- Compares replication and erasure coding quantitatively.
- Gets the write ordering right for consistency and garbage collection.
- Handles multipart, small objects, tiers and hot prefixes.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify API, durability, consistency, scale |
| 5 to 10 | Estimate data, disks, failures, metadata |
| 10 to 15 | API and data model |
| 15 to 25 | Architecture and PUT/GET paths |
| 25 to 33 | Durability: erasure coding, placement, repair |
| 33 to 40 | Metadata index, consistency, listing |
| 40 to 45 | Large and small objects, tiers, trade-offs |

**Common mistakes:** storing bytes in the metadata database; three full copies without discussing cost; ignoring repair time; making objects visible before bytes are durable.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Put and get | Plus versioning, lists | Plus durability target, consistency, cost |
| Estimation | None | Data size | Disks, failure rate, metadata size |
| Architecture | One server | Metadata + storage | Front ends, index, storage, background services |
| Durability | Replication | Erasure coding | Failure domains, repair speed, scrubbing |
| Metadata | Ignored | Key-value index | Range sharding, consistency, listing |
| Write path | Ignored | Writes bytes | Bytes then metadata commit, GC of orphans |
| Cost and scale | Ignored | Tiers | Packing, multipart, lifecycle, hot prefixes |

## 12. Concepts used

- [Storage types](../../concepts/07-storage/storage-types.md)
- [Distributed file systems](../../concepts/07-storage/distributed-file-systems.md)
- [RAID and erasure coding](../../concepts/07-storage/raid.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)

## References

- AWS, "Amazon S3 now delivers strong read-after-write consistency", 2020. https://aws.amazon.com/blogs/aws/amazon-s3-update-strong-read-after-write-consistency/
- Warfield et al., "Building and operating a pretty big storage system called S3", 2023. https://www.allthingsdistributed.com/2023/07/building-and-operating-a-pretty-big-storage-system.html
- Huang et al., "Erasure Coding in Windows Azure Storage", USENIX ATC 2012. https://www.usenix.org/conference/atc12/technical-sessions/presentation/huang
- Muralidhar et al., "f4: Facebook's Warm BLOB Storage System", OSDI 2014. https://www.usenix.org/conference/osdi14/technical-sessions/presentation/muralidhar
