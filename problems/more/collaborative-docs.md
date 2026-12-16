# Design collaborative documents

> Tier: More problems · Difficulty: hard · Concepts: [realtime delivery](../../concepts/08-specialised/realtime-delivery.md), [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [quorums and conflict resolution](../../concepts/03-distributing-data/quorums.md), [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md), [caching](../../concepts/04-performance/caching.md)

**In one line:** a Google Docs-style editor where many people type into the same document at once, see each other's cursors live, work offline, and always end up with the same text, with full version history.

<!-- anim: cd-ot -->

## 1. Clarify requirements

**Functional**

- Rich-text documents edited by many users at once; typing appears for others within a fraction of a second.
- Live cursors and selections; comments and suggestions anchored to text.
- Offline editing that merges on reconnect.
- Version history: see and restore earlier versions; who changed what.
- Sharing with view, comment and edit permissions.

**Non-functional**

- 100M documents edited a month; most have 1 to 3 editors at a time, some have 100 or more.
- Local edits appear instantly; remote edits within 200 ms in the same region.
- All replicas converge to the same content; no edit is lost once acknowledged.
- Large documents (hundreds of pages) open in under 2 seconds.

**Out of scope:** spreadsheets and slides specifics, export formats.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Active documents | 5M open at peak | 5M in-memory document sessions across servers |
| Operations | 5M docs × 1 op per second (batched keystrokes) | 5M ops per second |
| Op log | 5M ops per second × 100 bytes | About 40 TB a day before compaction into snapshots |
| Connections | 10M editors | WebSockets on a gateway fleet |
| Snapshots | Every few hundred ops | Bounded load time |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/docs/{id}                        -> latest snapshot + ops since + revision
WS   /v1/docs/{id}/session
  -> {type: "ops", base_rev: 41, ops: [{insert: "O", at: 1}], client_seq: 17}
  <- {type: "ack", client_seq: 17, rev: 42}
  <- {type: "remote", rev: 43, ops: [...], author}
  -> {type: "cursor", anchor, head}          (ephemeral, not stored)
GET  /v1/docs/{id}/revisions?before=          -> named and automatic versions
POST /v1/docs/{id}/restore {rev}
```

## 4. Data model

```mermaid
erDiagram
    DOCUMENT {
        string doc_id PK
        string owner_id
        bigint head_rev
        string acl_ref
    }
    OPERATION {
        string doc_id PK
        bigint rev PK
        string author_id
        blob ops
        timestamp at
    }
    SNAPSHOT {
        string doc_id PK
        bigint rev PK
        blob content_ref
    }
    COMMENT {
        string comment_id PK
        string doc_id FK
        string anchor "position that moves with edits"
        text body
    }
    DOCUMENT ||--o{ OPERATION : log
    DOCUMENT ||--o{ SNAPSHOT : checkpoints
    DOCUMENT ||--o{ COMMENT : has
```

## 5. High-level design

```mermaid
flowchart TB
    E[Editors in browsers and apps]:::client --> GW[WebSocket gateways]:::edge
    GW --> RT[Router<br/>doc id to session server]:::svc
    RT --> SS[Document session servers<br/>one owner per active doc, in memory]:::svc
    SS --> OL[(Op log<br/>append per doc)]:::db
    SS --> SN[(Snapshots<br/>object storage)]:::db
    SS --> PR[[Presence and cursors<br/>ephemeral pub/sub]]:::queue
    PR --> GW
    API[Docs API<br/>open, history, sharing]:::svc --> SN
    API --> OL
    OL --> IDX[Search and history indexers]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: cd-flow -->

### An edit's round trip

```mermaid
sequenceDiagram
    participant A as Alice editor
    participant S as Session server
    participant L as Op log
    participant B as Bob editor
    A->>A: apply locally, keep as pending
    A->>S: ops based on rev 41
    S->>S: transform against revs after 41
    S->>L: append as rev 42
    L-->>S: durable
    S-->>A: ack rev 42
    S-->>B: remote op rev 42
    B->>B: transform against own pending, apply
```

1. Opening a document loads the latest snapshot and the operations after it, and connects a session to the server that owns the document (consistent hashing on doc id).
2. The editor applies changes locally at once, sends operations tagged with the revision they were based on, and keeps them pending until acknowledged.
3. The session server orders operations, transforms late ones against what was committed since their base revision, appends them durably to the op log and broadcasts them.
4. Clients transform incoming operations against their own pending ones before applying, so every copy converges.
5. Cursors and presence travel on an ephemeral channel and are not stored.
6. Failure path: if a session server dies, another server takes ownership, rebuilds state from snapshot plus log, and clients reconnect and resend pending ops (deduplicated by client sequence numbers).

## 6. Deep dives

### Deep dive 1: OT versus CRDT

- Operational transformation (OT): a central server orders operations and transforms concurrent ones. Simple data, needs a server, proven in large editors.
- CRDTs: each character (or run) has a unique, ordered id so concurrent inserts merge without a central transform; great for offline and peer-to-peer, at the cost of more metadata and tombstones that need compaction.
- Rich text adds formatting ranges and structure (tables, lists); both approaches need careful rules for overlapping formatting.
- Many products use a central server even with CRDTs, for permissions, persistence and ordering.

### Deep dive 2: one owner per document

- All edits for a document go through one session server, which makes ordering easy and keeps the document in memory.
- Routing by consistent hashing; ownership is a lease so two servers never own the same doc.
- Very large audiences (a document viewed by 10K people): separate viewers (read-only broadcast via fan-out tiers) from editors.

<!-- anim: hash-ring -->

### Deep dive 3: history, snapshots and comments

- The op log is the source of truth (event sourcing); snapshots every N ops bound load time.
- Version history groups ops by author and time; restoring creates new ops that revert content, so history is never rewritten.
- Comments and suggestions are anchored to positions that are transformed with every edit, like cursors.
- Old ops can be compacted after snapshots, keeping named versions.

<!-- anim: es-replay -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      E1[Editors]:::client --> S1[Server saves whole doc on every change]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      E2[Editors]:::client --> G2[Gateways]:::edge --> R2[Router by doc id]:::svc --> S2[Session servers in memory]:::svc
      S2 --> L2[(Partitioned op log)]:::db
      S2 --> N2[(Snapshots)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Whole-document saves | Every keystroke | Ops plus periodic snapshots |
| Popular documents | Thousands of viewers | Separate viewer fan-out from editors |
| Load time | Long op logs | Snapshots, lazy loading of large docs |
| Server failure | In-memory sessions | Lease-based ownership, rebuild from log |
| Offline divergence | Long offline sessions | Transform or CRDT merge on reconnect |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Central server with OT | Peer-to-peer CRDT only | Ordering, permissions, simpler data |
| One owner per document | Any server handles any op | Easy ordering, in-memory speed |
| Op log plus snapshots | Save full document | Small writes, full history |
| Ephemeral cursors | Persist cursors | No value in storing them |

## 9. Senior signals

- Shows why naive position-based edits diverge and how OT or CRDTs fix it.
- Uses optimistic local application with pending ops and acknowledgements.
- Routes each document to one owner with leases and recovery.
- Models history with an op log and snapshots.
- Anchors comments and cursors through transformations.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify editing, offline, history, scale |
| 5 to 10 | Estimate ops and connections |
| 10 to 15 | API and data model |
| 15 to 25 | Edit path and convergence |
| 25 to 35 | Ownership, routing, recovery |
| 35 to 45 | History, comments, scaling, trade-offs |

**Common mistakes:** last-writer-wins on the whole document; locking paragraphs; saving the full document per keystroke; not handling reconnect with pending ops.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Shared text | Plus real time | Plus offline, history, cursors, comments |
| Convergence | Last write wins | Locks | OT or CRDT with explanation |
| Edit path | Save document | Send ops | Optimistic local, base revision, ack |
| Ownership | Any server | Sticky sessions | Lease-based owner per doc, recovery |
| Storage | Whole doc | Op log | Op log, snapshots, compaction |
| Presence | Ignored | Polling | Ephemeral pub/sub cursors |
| Scaling | Ignored | More servers | Routing, viewer fan-out, large docs |

## 12. Concepts used

- [Realtime delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Quorums and conflict resolution](../../concepts/03-distributing-data/quorums.md)
- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)
- [Caching](../../concepts/04-performance/caching.md)

## References

- Ellis and Gibbs, "Concurrency Control in Groupware Systems" (SIGMOD 1989). https://dl.acm.org/doi/10.1145/66926.66963
- Shapiro et al., "Conflict-free Replicated Data Types". https://inria.hal.science/inria-00609399
- Kleppmann et al., "Local-first software". https://www.inkandswitch.com/local-first/
