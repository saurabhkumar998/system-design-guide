# Design a content moderation system

> Tier: Arch 50 · Difficulty: medium to hard · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [vectors and ANN](../../concepts/08-specialised/vectors-ann.md), [Bloom filter](../../concepts/08-specialised/bloom-filter.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** check every post, comment, image and video on a social platform against the rules, removing the clearly bad automatically, sending the uncertain to people, and doing it fast enough that harmful content barely spreads.

<!-- anim: cm-thresholds -->

## 1. Clarify requirements

**Functional**

- Check new content (text, images, video, live streams) against policies: spam, nudity, violence, hate, self-harm, illegal content.
- Actions: allow, reduce distribution, age-restrict, hold, remove, ban account; per country where laws differ.
- User reports; human review queues with tools; appeals.
- Match against known bad media (re-uploads of removed content and industry hash lists).
- Transparency: notify users which rule was broken; reports for regulators.

**Non-functional**

- Volume: 100M posts a day, peaks of 5,000 per second; video is the expensive part.
- Latency: text and images decided in under a second before wide distribution; video within minutes, live streams continuously.
- Precision vs recall tunable per policy; severe harms favour recall.
- Reviewer well-being and accuracy (blurring, rotation, quality checks).

**Out of scope:** writing policies, training the models themselves (mention the feedback loop).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Posts | 100M a day | About 1,200 per second average, 5,000 at peak |
| Images | 40M a day, several classifiers each | Tens of thousands of GPU inferences per second at peak |
| Video | 2M a day, average 1 minute | Sample frames (1 per second) plus audio: 120M frame checks a day |
| Human review | 0.5% of posts sent to review | 500K items a day |
| Reviewers | About 1,000 items per reviewer per day | 500 reviewers, plus appeals and quality checks |
| Reports | 1% of viewers report something | Millions of reports a day, mostly duplicates |

<!-- anim: est-funnel -->

Humans are the scarcest resource. The whole design is a funnel that spends cheap computation first and human attention last, on the items where it matters most.

## 3. API design

```text
Internal, called by product services:
POST /moderation/check   {content_id, type, author_id, text, media_urls, surface, country}
     -> {decision: allow | hold | remove | limit, policies: [...], review_id?}   (sync for text and images)
POST /moderation/report  {content_id, reporter_id, reason}
Events consumed: content.created, content.edited, stream.segment
Reviewer tools:
GET  /review/queues/{queue}/next     -> item with context, history, similar decisions
POST /review/{id}/decision           {action, policy, notes}
POST /appeals                        {content_id, author_id, message}
```

## 4. Data model

```mermaid
erDiagram
    CONTENT_CASE {
        string content_id PK
        string author_id
        string type
        string state "pending, allowed, limited, removed"
        float max_score
        int report_count
        int reach_estimate
    }
    SIGNAL {
        string content_id FK
        string source "classifier, hash, report, rule"
        string policy
        float score
        string model_version
    }
    REVIEW_TASK {
        string task_id PK
        string content_id FK
        string queue "policy and language"
        int priority
        timestamp due_at
        string assigned_to
    }
    DECISION {
        string decision_id PK
        string content_id FK
        string actor "auto or reviewer"
        string action
        string policy
        timestamp at
    }
    MEDIA_HASH {
        string phash PK
        string source "removed before, industry list"
        string policy
    }
    CONTENT_CASE ||--o{ SIGNAL : has
    CONTENT_CASE ||--o{ REVIEW_TASK : "sent to"
    CONTENT_CASE ||--o{ DECISION : receives
```

## 5. High-level design

```mermaid
flowchart TB
    P[Product services]:::client --> GW[Moderation API<br/>sync path for text and images]:::svc
    P --> EV[[Content events]]:::queue
    GW --> HM[Hash matching<br/>perceptual hashes]:::cache
    GW --> CL[Classifiers<br/>text, image models on GPUs]:::svc
    EV --> VP[Video and audio pipeline<br/>frame sampling, speech to text]:::svc
    VP --> CL
    HM --> DE[Decision engine<br/>policies, thresholds, country rules]:::svc
    CL --> DE
    R[User reports]:::client --> AGG[Report aggregation]:::svc --> DE
    DE --> ACT[Actions: remove, limit, notify]:::svc
    DE --> RQ[[Review queues<br/>by policy, language, priority]]:::queue
    RQ --> RT[Reviewer tools]:::client
    RT --> ACT
    RT --> LB[(Labels for training)]:::db
    ACT --> AUD[(Decisions and audit log)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: cm-flow -->

### Checking a new image post

```mermaid
sequenceDiagram
    participant P as Post service
    participant M as Moderation API
    participant H as Hash match
    participant C as Classifiers
    participant D as Decision engine
    participant Q as Review queue
    P->>M: check post 991 (image and caption)
    M->>H: perceptual hash lookup
    H-->>M: no match
    M->>C: image and text models
    C-->>M: violence 0.71, spam 0.05
    M->>D: signals, author history, reach
    D-->>M: limit distribution and review
    D->>Q: task priority 2, queue violence-en
    M-->>P: publish with limited reach
```

1. Product services call the moderation API synchronously for text and images, with a timeout; video and live content go through an asynchronous pipeline.
2. Cheap checks first: blocklists, rules, hash matching against known bad media.
3. Classifiers score each policy; scores, author history and expected reach feed the decision engine.
4. Above the high threshold: act automatically. Between thresholds: limit and queue for review, prioritised by severity × reach. Below: allow.
5. Failure path: if classifiers are slow or down, fall back to rules and publish with reduced distribution until checks catch up, rather than blocking all posting or letting everything through unchecked.

## 6. Deep dives

### Deep dive 1: thresholds, precision and recall per policy

- Each policy has its own thresholds, set from measured precision and recall on labelled samples. For the most severe harms, lower thresholds (more removals, more review); for borderline policies, higher thresholds and more human review.
- Two thresholds make three bands: automatic action, human review, allow. Moving them trades reviewer workload against wrong removals and misses.
- Measure continuously: sample auto-decisions for human audit, track appeal overturn rates per policy and model version, and track prevalence (how often users actually see violating content) as the north-star metric.

### Deep dive 2: matching known content and copies

<!-- anim: ann-ivf -->

- Exact hashes miss re-encoded or cropped copies. Perceptual hashes (similar images give similar hashes) are compared by Hamming distance, using multi-index hashing or vector search for near neighbours.
- Every removal adds the hash to the platform's own list, so re-uploads are blocked instantly. Industry hash-sharing lists cover the worst illegal content.
- Text copies (spam campaigns, copypasta) are found with MinHash or embeddings, and coordinated accounts with graph signals (same device, same links, posting in bursts).

### Deep dive 3: human review at scale

<!-- anim: notif-priority -->

- Queues by policy, language and region, so reviewers have the right expertise. Priority = severity × expected reach × uncertainty; viral, uncertain content goes first.
- Deduplicate: one decision for all copies and all reports of the same item.
- Tools show context (thread, account history, similar past decisions) and protect reviewers (blur, greyscale, mute by default, limits on exposure time).
- Quality: a share of items is double-reviewed; disagreements improve the guidelines; decisions become training labels.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      P1[Posts]:::client --> K1[Keyword rules]:::svc --> H1[Small review team]:::client
    end
    subgraph X100[100x]
      P2[Posts]:::client --> HM2[Hash match]:::cache --> ML2[GPU classifier pools]:::svc
      ML2 --> DE2[Decision engine]:::svc --> RQ2[[Prioritised queues by language]]:::queue
      RQ2 --> RV2[Reviewers worldwide]:::client
      RV2 --> LB2[(Labels → retraining)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| GPU cost for video | Every frame of every video | Sample frames, cheap model first, expensive model on suspicious segments |
| Review backlog | Spikes after news events | Priority by reach × severity, temporary stricter thresholds |
| Report floods | Brigading, mass reports | Deduplicate per item, weight reporters by past accuracy |
| Language coverage | Hundreds of languages | Multilingual models, reviewers per language, translation aids |
| Adversaries adapt | Misspellings, image text, new memes | Continuous retraining, OCR, hash sharing |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Pre-publication check for text and images | Check only after publishing | Stops harm before it spreads; cheap enough |
| Asynchronous for video | Block upload until fully scanned | Long videos would take minutes to post |
| Limit reach while uncertain | Binary allow/remove | Reduces harm without wrong removals |
| Per-policy thresholds | One global threshold | Severity differs by policy |
| Humans for the uncertain band | Full automation | Context and nuance; source of training labels |

## 9. Senior signals

- Frames the system as a funnel with human review as the bottleneck.
- Uses two thresholds per policy and talks about precision, recall and prevalence.
- Prioritises review by severity and reach.
- Handles re-uploads with perceptual hashing.
- Includes appeals and overturn rates as feedback.
- Mentions reviewer well-being and adversarial adaptation.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify content types, policies, latency, actions |
| 5 to 10 | Estimate volumes, review load |
| 10 to 18 | Pipeline: rules, hashes, classifiers, decision engine |
| 18 to 25 | Thresholds and bands |
| 25 to 33 | Review queues, priority, tools |
| 33 to 40 | Video and live, scaling GPUs |
| 40 to 45 | Appeals, metrics, trade-offs |

**Common mistakes:** "an ML model removes bad posts" with no thresholds or review; no plan for copies; ignoring video cost; no feedback loop from reviewers and appeals.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Remove bad posts | Plus policies | Plus actions, appeals, country rules, latency |
| Estimation | None | Posts per second | Plus review load and video cost |
| Pipeline | One model | Rules + model | Rules, hashes, classifiers, decision engine |
| Decisions | Binary | Threshold | Two thresholds per policy, reach limiting |
| Human review | Ignored | Queue | Priority, routing, dedupe, quality, well-being |
| Copies and abuse | Ignored | Exact hash | Perceptual hash, coordinated behaviour |
| Feedback | None | Retraining | Appeals, overturn rates, prevalence metric |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Vectors and approximate nearest neighbours](../../concepts/08-specialised/vectors-ann.md)
- [Bloom filter](../../concepts/08-specialised/bloom-filter.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Meta Transparency Center, "How Meta prioritises content for review". https://transparency.meta.com/policies/improving/prioritizing-content-review/
- Meta, "PDQ and TMK+PDQF: open-source photo and video matching". https://about.fb.com/news/2019/08/open-source-photo-video-matching/
- Google Jigsaw, "Perspective API" (toxicity scoring). https://perspectiveapi.com/
