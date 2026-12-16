# RAID and durability

> Module 7: Storage internals · Depth: short explainer · Used in: database servers, storage systems, backup design, any discussion of "how durable is this data?"

**In one line:** RAID combines several disks so that the array is faster, survives disk failures, or both; distributed systems apply the same ideas (replication and erasure coding) across machines and data centres.

<!-- anim: raid-sim -->

## 1. The problem it solves

Disks fail. Large fleets see a few percent of drives fail each year, so a server with 8 disks will lose one sooner or later. One disk is also limited in speed. RAID (redundant array of independent disks) spreads data across several disks to gain speed (striping), survive failures (mirroring or parity), or both. The same building blocks reappear at cluster scale: HDFS keeps 3 replicas of each block, and object stores use erasure coding, which is RAID-style parity spread across many machines.

## 2. Intuition

Striping is splitting a book into chapters and giving each reader one chapter, so the book is read faster, but if one reader leaves, the book is incomplete. Mirroring is making a photocopy of the whole book. Parity is keeping, alongside 4 chapters, a "checksum chapter" from which any one missing chapter can be reconstructed, which costs only one extra chapter instead of four.

## 3. How it works

| Level | How | Usable capacity (n disks) | Survives | Good for |
| --- | --- | --- | --- | --- |
| RAID 0 | Stripe blocks across disks | n | 0 failures | Scratch space where speed matters and data is disposable |
| RAID 1 | Mirror every block on every disk | 1 disk | n - 1 failures | Boot disks, small critical volumes |
| RAID 5 | Stripe data with one parity block per stripe, rotated | n - 1 | 1 failure | Read-heavy storage on small disks |
| RAID 6 | Two independent parity blocks per stripe | n - 2 | 2 failures | Large disks, where rebuilds take a long time |
| RAID 10 | Mirror pairs, then stripe across pairs | n / 2 | 1 per pair | Databases: fast writes and fast rebuilds |

- **Parity** is the XOR of the data blocks in a stripe. If one block is lost, XOR of all the others recreates it.
- **Write penalty:** updating one block in RAID 5 means reading the old data and old parity, then writing new data and new parity: 4 disk operations. RAID 6 needs 6. Mirrors need 2.
- **Rebuild:** after a failure the array is degraded. The replacement disk is rebuilt by reading every other disk in full, which for 20 TB disks takes a day or more. During that time a second failure (RAID 5) or an unreadable sector loses data. This is why RAID 5 is avoided on large disks.

### Beyond one machine

| Technique | How | Overhead | Example |
| --- | --- | --- | --- |
| Replication | Keep 3 full copies on different machines and racks | 200% | HDFS, Cassandra, Kafka |
| Erasure coding | Split into k data and m parity fragments; any k of k + m rebuild the data | m / k, for example 6 + 3 = 50% | S3, Azure (local reconstruction codes), HDFS EC, Ceph |
| Geo-replication | Copies in another region | Another full copy | Disaster recovery |
| Backups | Point-in-time copies, ideally immutable and off-site | Varies | Protects against deletes, bugs, ransomware |

**RAID and replication are not backups.** They faithfully copy a mistaken `DELETE`, a corrupting bug or ransomware to every copy instantly. Durability needs both redundancy (against hardware failure) and versioned backups (against logical failure).

```mermaid
flowchart TB
    OBJ[Object 12 MB]:::client --> SPLIT[Split into 6 data fragments<br/>compute 3 parity fragments]:::svc
    SPLIT --> Z1[Zone A: fragments 1 2 3]:::db
    SPLIT --> Z2[Zone B: fragments 4 5 6]:::db
    SPLIT --> Z3[Zone C: parity 1 2 3]:::db
    Z1 -.any 6 of 9 fragments rebuild the object.-> READ[Read path]:::cache
    Z2 -.-> READ
    Z3 -.-> READ
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

## 4. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Replication vs erasure coding | Replication: simple, fast reads and repairs, 3 times the storage. Erasure coding: about 1.5 times the storage, but reads of lost fragments and repairs cost CPU and network. Hot data is usually replicated; warm and cold data erasure coded. |
| Hardware RAID vs software | Hardware controllers offload work and have battery-backed caches; software RAID (Linux md, ZFS) is flexible and avoids controller lock-in. |
| RAID in the cloud | Cloud volumes are already replicated; RAID 0 across volumes is sometimes used for throughput. |

## 5. In the interview

Mention durability in numbers: "Objects are erasure coded across three zones, which is how S3 reaches eleven nines; the metadata database uses replicated volumes plus daily snapshots and point-in-time recovery from the WAL." If asked about a single database server, RAID 10 on its local disks is the usual answer. Always add that backups are separate from redundancy.

## 6. Practice

<details><summary>Q1. You have six 16 TB disks. Compare RAID 5, RAID 6 and RAID 10 for a database.</summary>

RAID 5 gives 80 TB usable and survives one failure, but a rebuild reads 80 TB and takes well over a day, during which a second failure or read error loses the array; its 4-operation write penalty also hurts a write-heavy database. RAID 6 gives 64 TB and survives two failures, safer for big disks, but with an even bigger write penalty. RAID 10 gives 48 TB, has the best write performance (2 operations per write) and the fastest rebuild (copy from one mirror), and survives one failure per pair. For a database, RAID 10 is the usual choice; for a large read-mostly archive, RAID 6.

</details>

<details><summary>Q2. Why does an object store use 6 + 3 erasure coding across 3 zones instead of 3 replicas?</summary>

Storage overhead is 50% (9 fragments for 6 of data) instead of 200%, which at exabyte scale saves enormous cost. Any 6 of the 9 fragments rebuild the object, so it survives losing a whole zone (3 fragments) plus nothing more, or any 3 fragment failures. The price: reading after a failure needs fragments from several machines and CPU to decode, and repairs move more data over the network. For data that is written once and read occasionally, that trade is worth it.

</details>

## 7. Related

- Concepts: [Block, file and object storage](storage-types.md), [Replication](../03-distributing-data/replication.md), [Distributed file systems](distributed-file-systems.md), multi-region and disaster recovery
- Problems: backup system, file sharing service, object store design

## References

- Patterson, Gibson and Katz, "A Case for Redundant Arrays of Inexpensive Disks (RAID)", ACM SIGMOD 1988. https://www2.eecs.berkeley.edu/Pubs/TechRpts/1987/CSD-87-391.pdf
- Huang et al., "Erasure Coding in Windows Azure Storage", USENIX ATC 2012. https://www.usenix.org/conference/atc12/technical-sessions/presentation/huang
- Backblaze, "Hard Drive Stats" (annual failure rates). https://www.backblaze.com/cloud-storage/resources/hard-drive-test-data
- AWS documentation, "Data protection in Amazon S3". https://docs.aws.amazon.com/AmazonS3/latest/userguide/DataDurability.html
