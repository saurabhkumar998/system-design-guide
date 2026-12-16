# Design an email service

> Tier: More problems · Difficulty: hard · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [storage types](../../concepts/07-storage/storage-types.md), [sharding](../../concepts/03-distributing-data/sharding.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** a Gmail-style service that receives and sends internet email over SMTP, filters spam, stores mailboxes for hundreds of millions of users, syncs them to apps and searches them instantly.

<!-- anim: mail-retry -->

## 1. Clarify requirements

**Functional**

- Receive mail from the internet; send mail to any address.
- Mailbox: threads (conversations), labels or folders, read state, attachments, drafts.
- Search across all mail; filters and rules; spam and phishing protection.
- Clients: web, mobile apps with push, and standard protocols (IMAP) for third-party apps.

**Non-functional**

- 1B users, 100B messages received a day (most spam, rejected early), 10B stored a day.
- Never lose accepted mail; durable across datacenter failures.
- New mail visible within seconds; search results under 1 second.
- Storage efficient: 15 GB per user of quota, average use much lower.

**Out of scope:** calendar and contacts, ads.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Inbound SMTP connections | 100B a day | About 1.2M per second, mostly rejected by IP reputation |
| Stored messages | 10B a day × 75 KB average | 750 TB a day before compression and dedup |
| Total storage | 1B users × 2 GB average | About 2 EB, so tiering and erasure coding matter |
| Outbound | 2B a day | About 23K per second |
| Search index | Words per message | Index about 20 to 30% of text size, per user |

<!-- anim: est-funnel -->

## 3. API design

```text
Internet:  SMTP (port 25) inbound; SMTP submission (587) for clients; IMAP for third-party apps
App API:
GET  /v1/threads?label=INBOX&page_token=           -> thread summaries
GET  /v1/messages/{id}?format=full|metadata
POST /v1/messages/send  {to, cc, subject, body, attachments: [upload ids]}  (Idempotency-Key)
POST /v1/messages/{id}/modify {add_labels, remove_labels}
GET  /v1/history?since=sync_token                  -> changes for incremental sync
GET  /v1/search?q=from:asha has:attachment invoice
```

## 4. Data model

```mermaid
erDiagram
    MAILBOX {
        string user_id PK
        bigint history_id "increments on every change"
        bigint quota_used
    }
    MESSAGE {
        string user_id PK
        string message_id PK
        string thread_id
        string labels
        string header_summary
        string body_ref "content-addressed blob"
        bigint history_id
    }
    BLOB {
        string content_hash PK
        string location
        int refcount
    }
    HISTORY {
        string user_id PK
        bigint history_id PK
        string change "added, label changed, deleted"
    }
    OUTBOUND {
        string send_id PK
        string recipient_domain
        int attempts
        timestamp next_attempt
    }
    MAILBOX ||--o{ MESSAGE : contains
    MESSAGE }o--|| BLOB : references
    MAILBOX ||--o{ HISTORY : logs
```

## 5. High-level design

```mermaid
flowchart TB
    NET[Other mail servers]:::client --> MX[Inbound SMTP fleet<br/>IP reputation, TLS]:::edge
    MX --> IQ[[Durable inbound queue]]:::queue
    IQ --> AUTH[SPF, DKIM, DMARC checks]:::svc --> SPAM[Spam and malware classifiers]:::svc
    SPAM --> DEL[Delivery service<br/>rules, threading, labels]:::svc
    DEL --> MS[(Mailbox metadata<br/>sharded by user)]:::db
    DEL --> BS[(Blob store<br/>bodies and attachments)]:::db
    DEL --> IDX[Search indexer]:::svc --> SI[(Per-user search index)]:::db
    DEL --> PUSH[Push and sync notifier]:::svc --> APPS[Apps]:::client
    APPS --> API[Mail API and IMAP]:::svc --> MS
    API --> OQ[[Outbound queue per domain]]:::queue --> OUT[Outbound SMTP<br/>DKIM signing, retries]:::edge --> NET
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: mail-flow -->

### Sending mail

```mermaid
sequenceDiagram
    participant A as App
    participant S as Mail API
    participant Q as Outbound queue
    participant O as Outbound SMTP
    participant R as Recipient MX
    A->>S: send with idempotency key
    S->>S: store in Sent, scan attachments
    S->>Q: enqueue per recipient domain
    Q->>O: dequeue
    O->>O: DKIM sign
    O->>R: SMTP over TLS
    alt 4xx or timeout
        O->>Q: retry later with backoff
    else 5xx
        O->>S: bounce to sender
    end
```

1. Inbound SMTP servers reject most connections early using IP reputation and rate limits, then accept messages only after writing them to a durable queue (so "250 OK" means it will not be lost).
2. Authentication results and classifiers decide inbox, spam or reject.
3. Delivery applies user rules, threads the message (by headers and subject), stores the body once in a blob store and the metadata in the user's mailbox shard, appends a history entry, and indexes it.
4. Apps get a push, then fetch changes since their last history id.
5. Sending stores the message in Sent, queues it per recipient domain, signs it with DKIM, and delivers with retries and backoff.
6. Failure path: if a mailbox shard is down, delivery stays queued and retries; if a recipient server is down, outbound retries for days before bouncing.

## 6. Deep dives

### Deep dive 1: storage

- Separate small, hot metadata (headers, labels, thread ids) from large, cold bodies and attachments.
- Content-addressed blobs deduplicate attachments sent to many recipients.
- Tiering: recent mail on fast storage; old mail compressed and erasure coded on cheaper storage.
- Shard metadata by user: all of a user's operations stay on one shard, which keeps label changes and history atomic per mailbox.

### Deep dive 2: sync and search

- History log per mailbox: every change gets an increasing id; clients sync by asking for changes after their last id, and fall back to a full resync if it is too old.
- IMAP maps to the same model (UIDs per folder, flags).
- Search: a per-user inverted index (users only search their own mail), built incrementally on delivery; operators (from:, has:attachment, before:) map to fields.

<!-- anim: inv-index -->

### Deep dive 3: spam, abuse and deliverability

- Inbound: connection-level reputation, authentication (SPF, DKIM, DMARC), content classifiers, URL and attachment scanning, user feedback ("report spam") as training signal.
- Outbound: rate limits per account, detection of compromised accounts sending spam, separate IP pools for different traffic so one bad sender does not damage all mail.
- Deliverability: sign all outbound with DKIM, publish SPF and DMARC, handle bounces and feedback loops, respect recipient servers' rate limits.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      N1[Internet]:::client --> P1[Postfix + Dovecot on one server]:::svc --> D1[(Maildir on disk)]:::db
    end
    subgraph X100[100x]
      N2[Internet]:::client --> M2[MX fleet with reputation filtering]:::edge --> Q2[[Durable queues]]:::queue
      Q2 --> C2[Classifiers]:::svc --> D2[Delivery]:::svc
      D2 --> S2[(Metadata shards by user)]:::db
      D2 --> B2[(Deduplicated tiered blob store)]:::db
      D2 --> I2[(Per-user search index)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Spam volume | 90% of inbound | Reject at connection level, cheap checks first |
| Storage | Exabytes | Dedup, compression, erasure coding, tiering |
| Hot mailboxes | Shared inboxes with millions of messages | Sub-shard large mailboxes |
| Sync storms | Many devices reconnecting | History ids, push, rate limits |
| Outbound reputation | Compromised accounts | Rate limits, anomaly detection, IP pools |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Accept only after durable write | Accept then store | Never lose accepted mail |
| Metadata and blobs separated | Store raw messages together | Fast listing, cheap bodies |
| Per-user search index | One global index | Isolation, smaller queries |
| Reject in SMTP session | Accept then bounce | Avoids backscatter to forged senders |
| History-based sync | Full listing on refresh | Efficient for many devices |

## 9. Senior signals

- Knows the SMTP flow and that 4xx means retry, 5xx means fail.
- Uses SPF, DKIM and DMARC correctly and rejects before accepting.
- Separates metadata from blobs, deduplicates and tiers storage.
- Designs incremental sync with a history log.
- Treats spam and outbound reputation as core design concerns.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, protocols, scale |
| 5 to 10 | Estimate inbound, storage, outbound |
| 10 to 15 | APIs and data model |
| 15 to 25 | Inbound and outbound pipelines |
| 25 to 35 | Storage, sync, search |
| 35 to 45 | Spam, deliverability, scaling, trade-offs |

**Common mistakes:** ignoring that most inbound is spam; replying 250 before the message is durable; storing whole MIME messages in a relational table; no incremental sync; forgetting outbound retries and bounces.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Send and receive | Plus mailbox | Plus search, sync, spam, durability |
| Protocols | Ignored | SMTP named | SMTP flow, retries, IMAP, auth checks |
| Inbound pipeline | Direct to DB | Queue | Early rejection, durable accept, classifiers |
| Storage | One table | Blob store | Metadata vs blobs, dedup, tiering, sharding |
| Sync and search | Polling | Push | History ids, per-user index |
| Outbound | Send directly | Queue | Per-domain queues, backoff, DKIM, bounces |
| Abuse | Ignored | Spam filter | Reputation, rate limits, IP pools |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- IETF, "RFC 5321: Simple Mail Transfer Protocol". https://www.rfc-editor.org/rfc/rfc5321
- IETF, "RFC 7489: Domain-based Message Authentication, Reporting, and Conformance (DMARC)". https://www.rfc-editor.org/rfc/rfc7489
- IETF, "RFC 6376: DomainKeys Identified Mail (DKIM) Signatures". https://www.rfc-editor.org/rfc/rfc6376
