# Design cloud file storage (Dropbox or Google Drive)

> Tier: Arch 50 · Difficulty: hard · Concepts: [storage types](../../concepts/07-storage/storage-types.md), [sharding](../../concepts/03-distributing-data/sharding.md), [real-time delivery](../../concepts/08-specialised/realtime-delivery.md), [Merkle trees](../../concepts/03-distributing-data/merkle-tree.md), [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md)

**In one line:** let people keep files in the cloud, sync them across laptops and phones within seconds, share folders, and restore old versions, while moving as few bytes as possible.

<!-- anim: fs-sync -->

## 1. Clarify requirements

**Functional**

- Upload, download, delete, move and rename files and folders; files up to 50 GB.
- Automatic sync across a user's devices, including offline edits.
- Share files and folders with permissions (view, edit); shared folders appear in each member's tree.
- Version history and restore; trash.

**Non-functional**

- 500M users, 100M daily active; 1 billion file changes per day.
- Durability: never lose a committed file (eleven nines on stored bytes).
- Sync latency: a change on one device appears on others within seconds.
- Bandwidth efficiency: upload and download only what changed.

**Out of scope:** real-time collaborative editing inside documents (mention OT and CRDTs), full-text search over contents, virus scanning.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Stored data | 500M users × 10 GB average used | 5 EB logical; much less after dedupe |
| Changes | 1B per day ÷ 86,400 | About 12k metadata commits per second, 40k at peak |
| New bytes | 1B changes × 1 MB changed on average | About 1 PB per day uploaded |
| Blocks | 4 MB blocks | About 250M new blocks per day |
| Metadata rows | Trillions of file versions and block references | Heavily sharded metadata store |

<!-- anim: fs-chunks -->

## 3. API design

```text
POST /v1/blocks/check        {hashes: [...]}             -> {missing: [...]}
PUT  /v1/blocks/{sha256}     body=compressed block       (direct to block store, signed URL)
POST /v1/files/commit        {path or file_id, parent_rev, blocks: [h1, h2, ...], size, mtime}
                             -> {rev} | 409 conflict
GET  /v1/changes?cursor=…    -> {entries: [...], cursor, has_more}   (long-poll variant: /v1/changes/wait)
GET  /v1/files/{id}?rev=…    -> block list; then GET blocks
POST /v1/shares              {folder_id, user, role}
GET  /v1/files/{id}/revisions
```

Uploading is two-phase: send blocks the server lacks, then commit metadata. A commit names its parent revision, so the server can detect conflicts.

## 4. Data model

```mermaid
erDiagram
    NAMESPACE {
        bigint ns_id PK "a user's root or a shared folder"
        bigint journal_cursor "latest change number"
    }
    FILE_ENTRY {
        bigint ns_id PK
        string path PK
        bigint file_id
        bigint rev
        bool deleted
    }
    FILE_VERSION {
        bigint file_id PK
        bigint rev PK
        string block_hashes "ordered list"
        bigint size
        timestamp modified_at
    }
    BLOCK {
        string sha256 PK
        int size
        int ref_count
        string location
    }
    JOURNAL {
        bigint ns_id PK
        bigint seq PK
        string change "added, modified, deleted path"
    }
    NAMESPACE ||--o{ FILE_ENTRY : contains
    FILE_ENTRY ||--o{ FILE_VERSION : has
    NAMESPACE ||--o{ JOURNAL : logs
```

- **Metadata** (namespaces, paths, versions, journal) in a sharded relational store, sharded by namespace so a folder's changes are one ordered journal.
- **Blocks** in a content-addressed blob store: the key is the hash of the content, so identical blocks are stored once.
- Each namespace has a **journal**: an ordered list of changes that clients follow with a cursor.

## 5. High-level design

```mermaid
flowchart TB
    D[Desktop and mobile clients<br/>watcher, chunker, local DB]:::client --> API[API servers]:::svc
    API --> MD[(Metadata store<br/>sharded by namespace)]:::db
    D -->|signed URLs| BS[(Block store<br/>content addressed, erasure coded)]:::db
    API --> NS[Notification service<br/>long-poll connections]:::queue
    NS --> D
    API --> PERM[Sharing and permissions]:::svc
    MD -.journal.-> NS
    BS -.cold tier.-> COLD[(Cold storage for old versions)]:::db
    WEB[Web and previews]:::client --> API
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### Upload a change

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant B as Block store
    participant M as Metadata
    participant N as Notifier
    C->>C: chunk file, hash blocks
    C->>A: which of these hashes are missing
    A-->>C: only h9
    C->>B: upload h9
    C->>A: commit v8 based on v7 with blocks list
    A->>M: insert version, update entry, append journal (one transaction)
    M-->>A: rev 8, journal seq 5521
    A-->>C: committed
    A->>N: namespace changed
    N-->>C: other devices fetch changes since their cursor
```

1. The client watches the file system, splits changed files into blocks and hashes them.
2. It asks which hashes are missing, uploads only those directly to the block store, then commits the new block list with the parent revision.
3. The metadata commit (new version, path entry, journal append) is one transaction on the namespace's shard.
4. The notifier wakes other devices, which fetch journal entries since their cursor and download only missing blocks.
5. Failure path: an interrupted upload resumes by re-checking which blocks are missing; a commit against a stale parent fails and becomes a conflicted copy; blocks never committed are garbage-collected later.

## 6. Deep dives

### Deep dive 1: chunking, dedupe and delta sync

- Fixed-size blocks are simple but an insertion shifts every later block. **Content-defined chunking** (boundaries chosen by a rolling hash) keeps unchanged regions as the same chunks.
- Content addressing gives dedupe across versions, files and even users (with care for privacy: per-user salt or convergent encryption trade-offs).
- Small files are packed together; big files upload blocks in parallel with resume.
- Compression per block; rsync-style deltas within a block for further savings.

### Deep dive 2: metadata consistency and the journal

- The journal per namespace gives a total order of changes; a client cursor is a position in it, so sync is "give me everything after X".
- Shared folders are their own namespaces mounted into members' trees, so one change appears in one journal however many people share it.
- Moves and renames are metadata-only; no bytes move.
- Conflicts: commits carry the parent revision; a stale commit yields a "conflicted copy" so nothing is silently overwritten.

<!-- anim: isolation-anomalies -->

### Deep dive 3: durable, cheap block storage

<!-- anim: s3-ec -->

- Blocks are immutable, so caching and replication are easy; erasure coding across zones keeps durability high at about 1.5× storage.
- Reference counting or mark-and-sweep garbage collection removes blocks no version references (after trash and version retention expire).
- Old versions and rarely accessed files move to colder, cheaper tiers.
- Integrity: block hashes double as checksums; clients verify after download.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::client --> S1[App + one SQL DB + S3]:::svc
    end
    subgraph X100[100x]
      C2[Clients with chunking]:::client --> A2[API fleet]:::svc
      A2 --> M2[(Metadata sharded by namespace)]:::db
      C2 --> B2[(Content-addressed block store, multi-zone)]:::db
      A2 --> N2[Notifier fleet with long polls]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Metadata DB | Trillions of rows, 40k commits per second | Shard by namespace, keep hot data small |
| Huge shared folders | Company-wide folders | Dedicated shards, paginated journal reads |
| Notification connections | Hundreds of millions of devices | Long-poll fleet, lightweight "something changed" pokes |
| Storage cost | Exabytes | Dedupe, erasure coding, cold tiers |
| Upload bandwidth | Large edits | Content-defined chunking, compression, parallel resumable uploads |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Blocks + metadata split | Store whole files | Delta sync, dedupe, resumable uploads |
| Content-defined chunks | Fixed blocks only | Insertions don't invalidate the rest |
| Journal + cursor | Clients diff full trees | Cheap incremental sync |
| Conflicted copies | Last writer wins | Never lose a user's work |
| Notifications as pokes | Pushing full changes | Simple, reliable; clients pull with cursor |

## 9. Senior signals

- Splits metadata from content and explains why.
- Uses chunking, hashing and dedupe to minimise bytes, and knows content-defined chunking.
- Designs sync around an ordered journal and cursors.
- Handles conflicts without data loss.
- Addresses durability and cost with erasure coding, garbage collection and tiering.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify sync, sharing, versions, scale |
| 5 to 10 | Estimate storage, change rate, bandwidth |
| 10 to 15 | API: check, upload, commit, changes |
| 15 to 25 | Architecture: client, metadata, block store, notifications |
| 25 to 33 | Chunking, dedupe, delta sync |
| 33 to 40 | Journal, cursors, conflicts, sharing |
| 40 to 45 | Durability, garbage collection, trade-offs |

**Common mistakes:** uploading whole files on every change; storing file bytes in the metadata database; polling full folder listings; overwriting on conflict.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Upload and download | Plus sync | Plus sharing, versions, efficiency goals |
| Estimation | None | Storage | Change rate, bandwidth, block counts |
| Data split | Files in DB | Files in blob store | Blocks + metadata with content addressing |
| Transfer efficiency | Whole files | Blocks | Content-defined chunking, dedupe, resume |
| Sync protocol | Polling trees | Notifications | Journal with cursors, pokes, offline handling |
| Conflicts | Ignored | Last write wins | Parent revision checks, conflicted copies |
| Storage durability | Ignored | Replication | Erasure coding, GC, tiering, integrity |

## 12. Concepts used

- [Storage types](../../concepts/07-storage/storage-types.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Merkle trees](../../concepts/03-distributing-data/merkle-tree.md)
- [Isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md)

## References

- Dropbox Tech Blog, "Streaming File Synchronization", 2014. https://dropbox.tech/infrastructure/streaming-file-synchronization
- Dropbox Tech Blog, "Rewriting the heart of our sync engine", 2020. https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine
- Muthitacharoen, Chen, Mazières, "A Low-bandwidth Network File System" (content-defined chunking), SOSP 2001. https://pdos.csail.mit.edu/papers/lbfs:sosp01/lbfs.pdf
- Dropbox Tech Blog, "Inside the Magic Pocket". https://dropbox.tech/infrastructure/inside-the-magic-pocket
