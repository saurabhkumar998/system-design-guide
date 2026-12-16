# Design a shared calendar

> Tier: More problems · Difficulty: medium · Concepts: [indexing](../../concepts/02-databases/indexing.md), [sharding](../../concepts/03-distributing-data/sharding.md), [message queues](../../concepts/05-async-events/message-queues.md), [caching](../../concepts/04-performance/caching.md), [API design](../../concepts/01-foundations/api-design.md)

**In one line:** a Google Calendar-style service where people create events and recurring meetings across time zones, invite others, see free/busy, get reminders, and sync to every device.

<!-- anim: cal-tz -->

## 1. Clarify requirements

**Functional**

- Calendars per user (and shared or team calendars); events with title, time, time zone, location, attendees.
- Recurring events with rules (weekly on Mon and Wed, monthly on the last Friday) and exceptions.
- Invitations with responses (accept, decline, tentative); external attendees by email.
- Free/busy lookup and "find a time"; reminders (notification, email).
- Sharing permissions: see free/busy only, see details, edit.
- Sync to mobile and desktop clients, including standard protocols (CalDAV, iCalendar).

**Non-functional**

- 500M users, 5B events stored; reads dominate (opening a week view).
- Week view loads under 200 ms; changes appear on other devices within seconds.
- Reminders fire on time (within a few seconds of their time).
- Correct across time zones and daylight-saving changes.

**Out of scope:** video conferencing, room hardware.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Events | 5B × 2 KB | About 10 TB, sharded by calendar |
| Calendar views | 500M users × 10 a day | About 60K per second |
| Writes | 500M × 2 a day | About 12K per second |
| Reminders | 1B a day | About 12K per second, peaks on the hour and half hour |
| Free/busy queries | 10% of views | About 6K per second, each across several users |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/calendars/{cal}/events?start=2026-03-02T00:00Z&end=2026-03-09T00:00Z   (recurrences expanded)
POST /v1/calendars/{cal}/events  {summary, start: {date_time, time_zone}, end, rrule?, attendees, reminders}
PATCH /v1/calendars/{cal}/events/{id}?scope=this|following|all
POST /v1/events/{id}/respond  {status: accepted|declined|tentative}
POST /v1/freebusy  {users: [...], start, end}   -> busy intervals per user
GET  /v1/calendars/{cal}/changes?sync_token=     -> incremental sync
```

## 4. Data model

```mermaid
erDiagram
    CALENDAR {
        string calendar_id PK
        string owner_id
        string time_zone
    }
    EVENT {
        string event_id PK
        string calendar_id FK
        string organizer_id
        timestamp start_local
        string time_zone
        int duration_min
        string rrule "null if single"
        timestamp series_until
    }
    EXCEPTION {
        string event_id PK
        timestamp original_start PK
        string change "moved, cancelled, edited"
    }
    ATTENDEE {
        string event_id PK
        string user_or_email PK
        string response
    }
    BUSY_INTERVAL {
        string user_id PK
        timestamp start_utc PK
        timestamp end_utc
        string event_id
    }
    ACL {
        string calendar_id PK
        string grantee PK
        string role
    }
    CALENDAR ||--o{ EVENT : holds
    EVENT ||--o{ EXCEPTION : overrides
    EVENT ||--o{ ATTENDEE : invites
```

## 5. High-level design

```mermaid
flowchart TB
    C[Web, mobile, CalDAV clients]:::client --> API[Calendar API]:::svc
    API --> EDB[(Events DB<br/>sharded by calendar)]:::db
    API --> ACL[(Sharing ACLs)]:::db
    API --> FB[(Free/busy index<br/>expanded intervals)]:::cache
    API --> EV[[Change events]]:::queue
    EV --> FAN[Attendee fan-out<br/>invites, attendee calendars]:::svc
    EV --> EXP[Expander<br/>updates busy intervals]:::svc --> FB
    EV --> REM[Reminder scheduler<br/>time-bucketed]:::svc --> NOTIF[Push and email]:::edge
    EV --> SYNC[Sync notifier]:::svc --> C
    FAN --> MAIL[iCalendar email to external]:::edge
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: cal-flow -->

### Opening a week view

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant D as Events DB
    C->>A: events for my calendars, 2 to 9 March
    A->>D: single events in range, plus series active in range
    D-->>A: rows and exceptions
    A->>A: expand RRULEs in each event's own time zone
    A->>A: apply exceptions, convert to viewer zone
    A-->>C: occurrences with ids and original starts
```

1. Events are stored once, on the organiser's calendar, with their own time zone and recurrence rule; attendees get attendee rows that link their calendars to the event.
2. Range queries read single events by time index and recurring series whose range overlaps the window; occurrences are expanded at read time and exceptions applied.
3. Change events drive invitations, attendee calendar updates, the free/busy index, reminder scheduling and device sync.
4. Free/busy uses a precomputed table of busy intervals in UTC for a rolling window (for example a year ahead), so "find a time" across 10 people is a few indexed range reads.
5. Reminders are placed into time buckets and fired by workers that scan the current bucket.
6. Failure path: if the reminder workers fall behind, they fire late reminders up to a cutoff and skip stale ones; fan-out retries are idempotent per (event, attendee).

## 6. Deep dives

### Deep dive 1: time zones and recurrence

- Store recurring events as local wall-clock time plus an IANA time zone (America/New_York), not as UTC, so 9:00 stays 9:00 across daylight-saving changes.
- All-day events are dates, not times; they do not shift with time zones.
- Expansion is in the event's zone, then conversion to the viewer's zone.
- Infinite recurrences are never fully materialised; the busy index expands only a rolling horizon.
- Time zone rules change (governments change DST); keep the tz database updated and re-expand affected intervals.

### Deep dive 2: editing recurring events

- "This occurrence only" creates an exception keyed by the original start time.
- "This and following" splits the series: end the old rule before the date, create a new series from it.
- "All occurrences" updates the master; existing exceptions may need reconciliation (keep, drop, or shift).
- Attendee responses can be per occurrence.

### Deep dive 3: reminders and sync

- Reminder scheduling: on change, compute next reminder times and put them into minute buckets (sorted set or time-partitioned table); workers fire each bucket, then schedule the next occurrence's reminder.
- Peaks on the hour: spread work and pre-load buckets.
- Sync: per-calendar change log with sync tokens; clients ask for changes since their token; push wakes them.

<!-- anim: js-buckets -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::client --> A1[App]:::svc --> D1[(One DB)]:::db
    end
    subgraph X100[100x]
      C2[Clients]:::client --> A2[API fleet]:::svc --> D2[(Events sharded by calendar)]:::db
      A2 --> F2[(Free/busy index)]:::cache
      A2 --> Q2[[Change stream]]:::queue --> W2[Fan-out, reminders, sync]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Free/busy across many users | Find a time for 20 people | Precomputed busy intervals |
| Reminder peaks | Top of the hour | Time buckets, pre-scheduling, many workers |
| Big meetings | All-hands with 50K attendees | Attendee rows streamed, lazy materialisation |
| Recurrence expansion | Long ranges | Expand only the window, cache expansions |
| Sync storms | Many devices | Sync tokens, push, rate limits |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Local time + zone for recurring | UTC only | Correct across DST |
| Expand at read time | Store every occurrence | Infinite series, cheap edits |
| Precomputed busy index | Expand on every free/busy query | Fast multi-user lookups |
| One master event, attendee rows | Copy per attendee | One source of truth |

## 9. Senior signals

- Handles time zones and DST correctly with local time plus zone.
- Models recurrence rules, exceptions and "this and following" splits.
- Precomputes free/busy and explains the horizon.
- Designs reminders as time-bucketed scheduling.
- Plans incremental sync and external invitations.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, sharing, sync, scale |
| 5 to 10 | Estimate |
| 10 to 15 | API and data model |
| 15 to 25 | Read path with recurrence expansion |
| 25 to 35 | Time zones, exceptions, free/busy |
| 35 to 45 | Reminders, sync, scaling, trade-offs |

**Common mistakes:** storing recurring events in UTC; materialising infinite series; per-query expansion for free/busy across many users; polling for reminders by scanning all events.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Events | Plus invites | Plus recurrence, free/busy, reminders, sync |
| Time handling | Ignored | UTC everywhere | Local time + zone, all-day dates, tz updates |
| Recurrence | Copies | RRULE | RRULE, exceptions, series split |
| Free/busy | Query events | Cache | Precomputed intervals with horizon |
| Reminders | Cron scan | Queue | Time buckets, peaks, next occurrence |
| Sync | Full reload | Polling | Sync tokens and push |
| Scaling | Ignored | Replicas | Sharding by calendar, async fan-out |

## 12. Concepts used

- [Indexing](../../concepts/02-databases/indexing.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Caching](../../concepts/04-performance/caching.md)
- [API design](../../concepts/01-foundations/api-design.md)

## References

- IETF, "RFC 5545: Internet Calendaring and Scheduling Core Object Specification (iCalendar)". https://www.rfc-editor.org/rfc/rfc5545
- IETF, "RFC 4791: Calendaring Extensions to WebDAV (CalDAV)". https://www.rfc-editor.org/rfc/rfc4791
- IANA, "Time Zone Database". https://www.iana.org/time-zones
