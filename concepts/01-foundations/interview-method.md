# The interview method

> Module 1: Foundations and interview method · Depth: deep dive · Used in: every problem page's "45-minute script"

**In one line:** a system design round is a 45-minute conversation with a fixed shape: agree what to build, size it, sketch it, go deep where it is hard, and show you know what breaks.

<!-- anim: interview-flow -->

## 1. The problem it solves

Most people who fail a system design round know enough. They fail on process: they start drawing before agreeing what to build, spend twenty minutes on a detail nobody asked about, or run out of time before saying anything about failures. The interviewer can only score what they see in 45 minutes, and a disorganised session hides good knowledge.

A repeatable method fixes that. It makes sure every signal the interviewer is looking for comes up, it keeps you calm because you always know what comes next, and it leaves most of the time for the parts where senior candidates stand out.

## 2. Intuition

Think of an architect meeting a client about a house. They do not start by drawing the staircase. They first ask who will live there, the budget and the plot size. Then they sketch the rooms and how people move between them. Only then do they go into the hard parts for this house, such as a steep slope or a long span. At the end they talk through what happens when the family grows. The interview round follows the same order, and the interviewer plays the client.

## 3. How it works

### What the interviewer is scoring

Most companies score some version of these areas. Knowing them tells you what to make visible.

| Area | What they want to see | How you show it |
| --- | --- | --- |
| Problem scoping | You find the real requirements and constraints | Ask focused questions; write down requirements; state what is out of scope |
| High-level design | A simple design that works end to end | A clean diagram; walk one request through it |
| Depth | You understand the hard parts of this specific problem | Two or three deep dives, each with options and trade-offs |
| Trade-offs | You choose for reasons, not from habit | "I pick X over Y because of Z; the cost is W" |
| Scale and reliability | You know what breaks and how to fix it | Bottlenecks at 10x; failure paths; monitoring |
| Communication | You lead, listen and adjust | Signpost each phase; check in; take hints quickly |

### The six phases

| Phase | Time (45 min) | Output on the board |
| --- | --- | --- |
| 1. Clarify | 0 to 5 | Functional requirements (3 to 5), non-functional requirements with numbers, out of scope |
| 2. Estimate | 5 to 10 | QPS, storage, bandwidth, and what each implies |
| 3. API and data model | 10 to 15 | Endpoints; entities and keys; the store and why |
| 4. High-level design | 15 to 25 | Box diagram; the main write and read paths |
| 5. Deep dives | 25 to 40 | 2 or 3 hard parts, each with options, a choice and a failure path |
| 6. Wrap up | 40 to 45 | Bottlenecks at 10x and 100x, monitoring, summary of trade-offs |

For a 60-minute round, scale every phase up, mostly the deep dives. Some interviewers skip phases ("assume the API is obvious"), so follow their lead.

```mermaid
flowchart TB
    S([Problem statement]):::client --> C[Clarify:<br/>features, scale, constraints]:::svc
    C --> E{Does scale matter<br/>for this problem?}:::edge
    E -->|yes| N[Estimate QPS,<br/>storage, bandwidth]:::svc
    E -->|interviewer says skip| A
    N --> A[API and data model]:::svc
    A --> H[High-level design:<br/>write path, read path]:::db
    H --> D{Interviewer steering?}:::edge
    D -->|yes| F[Follow their deep dive]:::cache
    D -->|no| P[Pick the 2 hardest parts<br/>for this problem]:::cache
    F & P --> W[Wrap up: 10x bottlenecks,<br/>failures, monitoring, trade-offs]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Phase 1: Clarify

Ask questions in four groups, and write the answers down where the interviewer can see them.

- **Users and features:** Who uses it? What are the 3 to 5 things it must do? Which one matters most?
- **Scale:** Daily active users? Read to write ratio? How much data, and how long is it kept?
- **Quality targets:** Latency for the main action (for example p99 under 200 ms)? Availability? Can users see slightly stale data, or must it be strongly consistent? Is losing data acceptable anywhere?
- **Boundaries:** Mobile, web or both? One region or global? What is explicitly out of scope?

Stop after about five minutes. If something is unclear, make a reasonable assumption and say it: "I'll assume 100 million users and that a few seconds of staleness in the feed is fine."

### Phase 2: Estimate

Covered in detail on the [estimation page](estimation.md). Keep it to five minutes, and end each number with what it means for the design.

### Phase 3: API and data model

List the main endpoints with their inputs and outputs. Then list the core entities, their keys, and the main queries. Choose the database from the access patterns ("every read is by short code, so a key-value store"), not from habit.

### Phase 4: High-level design

Draw the simplest design that meets every functional requirement. Then walk through it: "A write comes in here, goes there, and is stored here. A read comes in here…". Check each requirement against the diagram. Add components only with a reason. A queue needs a stated job, such as "absorb spikes" or "make delivery asynchronous".

### Phase 5: Deep dives

This is where most of the score is decided at senior level. Choose the parts that are hard for this specific problem, such as code generation for a URL shortener, fan-out for a news feed, or matching for ride hailing. For each one:

1. State the problem precisely ("a celebrity with 50 million followers posts; we cannot write 50 million feed entries synchronously").
2. Give two or three options.
3. Compare them on the criteria that matter here (latency, cost, consistency, complexity).
4. Choose, and say what you give up.
5. Show one failure path and how the design handles it.

If the interviewer pushes in a direction, go there. Their questions tell you what they want to score.

### Phase 6: Wrap up

Name what breaks first as traffic grows 10 times and 100 times, and the fix for each. Say what you would monitor (error rate, p99 latency, queue lag, cache hit ratio) and alert on. Finish with a one-minute summary of the key trade-offs you made.

## 4. Practice with a pacer

Pick a problem, start the pacer and talk out loud as if the interviewer were there. The bar shows where you should be. Use demo speed to see the whole flow in under a minute.

<!-- anim: interview-timer -->

## 5. Workflow: a strong round versus a weak one

The animation at the top has two scenarios. Here they are side by side.

| Moment | Strong round | Weak round |
| --- | --- | --- |
| Minute 1 | "Before I design, can I ask a few questions about scope and scale?" | Starts drawing a load balancer |
| Minute 8 | "So about 50,000 reads a second at peak; that tells me we need a cache." | No numbers, or numbers with no conclusion |
| Minute 20 | Walks one request through a 6-box diagram | A 20-box diagram with Kafka, Kubernetes and three databases, none justified |
| Minute 30 | "The hard part here is fan-out for celebrity accounts. Two options…" | Explains how a B-tree works in detail |
| Minute 42 | "At 10x the database write rate is the first limit; we'd partition by user ID." | "Out of time" |

### Failure path: what to do when you get stuck

- **You do not know a technology the interviewer mentions.** Say so, and reason from first principles: "I haven't used it, but if it's a log-based queue, then…"
- **You realise an earlier choice was wrong.** Say it and fix it. Changing your mind with a reason is a good signal.
- **The interviewer goes quiet.** Check in: "Would you like me to go deeper on storage, or move on to the read path?"
- **You are running late.** Skip ahead: "In the interest of time, let me cover failure handling and scaling, then come back if we have time."

## 6. Variants and trade-offs

| Format | What changes | Adjust by |
| --- | --- | --- |
| Product design (for example "design Instagram") | More weight on features, data model and API | Spend longer on clarifying and the data model |
| Infrastructure design (for example "design a rate limiter") | More weight on algorithms, consistency and performance | Short clarify; long deep dives |
| Interviewer-led | They ask questions and steer | Answer crisply, then offer depth |
| Candidate-led (most common at senior level) | You drive the whole hour | Signpost each phase out loud |
| Whiteboard or online diagram tool | Drawing speed matters | Practise a small set of shapes and a left-to-right layout |

## 7. Numbers to remember

| Item | Guide |
| --- | --- |
| Clarifying questions | 5 to 10, in about 5 minutes |
| Functional requirements | 3 to 5 core ones |
| Boxes in the first diagram | About 6 to 10 |
| Deep dives | 2 or 3 |
| Time on deep dives | A third of the session or more |
| Check-ins with the interviewer | At the end of each phase |

## 8. Failure modes

| Mistake | Why it hurts | Instead |
| --- | --- | --- |
| No clarifying questions | You may design the wrong system; shows poor scoping | Always spend the first few minutes on requirements |
| Naming technologies instead of ideas | "Use Kafka" shows no understanding | "A durable, partitioned log so consumers can replay", then name Kafka as one option |
| Over-engineering at the start | Complex designs hide mistakes and eat time | Start simple, then scale the parts the numbers say need it |
| One option only | No evidence of judgement | Always compare at least two |
| Ignoring failures | Real systems fail; seniors design for it | Give each deep dive a failure path |
| Not listening to hints | The interviewer is telling you what they want to score | When they ask, go there |
| Silent thinking | The interviewer cannot score thoughts | Think out loud, even when unsure |

## 9. Used in practice

The method mirrors how real design reviews work. A design document at most product companies has the same sections: context and goals, non-goals, scale and constraints, the proposed design, alternatives considered, and risks and operations. Practising the interview this way also prepares you to write and review real designs.

## 10. In the interview

**Opening line:** "Let me first make sure I understand the scope and scale, then I'll estimate, sketch a high-level design, and we can go deep on the hardest parts. Does that work for you?"

**Signposting lines:** "Those are the requirements. Let me do a quick estimate." "The high-level design is done. I think the hardest parts are X and Y. Which would you like first?" "I have about five minutes, so let me cover scaling and failure handling."

**Follow-ups to expect at senior level:** "What would you change if traffic grew 100 times?" "How would you roll this out safely?" "What would you monitor?" "What happens if this component goes down?" "Where would you cut scope to ship in three months?"

## 11. Practice

<details><summary>Q1. You are asked to "design YouTube". Write your first five clarifying questions.</summary>

1. Which features are in scope: upload, playback, search, comments, recommendations? (Agree on upload and playback as the core.)
2. How many daily active users, and how many uploads a day?
3. What playback quality and start-up latency do we target, and on which devices?
4. Global or one region?
5. Are live streaming and monetisation out of scope?

Then state assumptions for anything left open.

</details>

<details><summary>Q2. Twenty minutes in, the interviewer asks "how would you make sure a message is never delivered twice?" but you had planned to discuss storage next. What do you do?</summary>

Switch to their question. It tells you what they want to score. Answer it as a deep dive: name the problem (at-least-once delivery causes duplicates), give the options (idempotent consumers with a dedupe key, transactional outbox, exactly-once features of the broker), choose one and give its failure path. Then offer to return to storage if there is time.

</details>

<details><summary>Q3. What is wrong with this answer: "We'll use microservices on Kubernetes with Kafka and Cassandra for scalability"?</summary>

It names technologies without connecting them to requirements. The interviewer learns nothing about your reasoning. Better: "Writes are 60,000 a second and mostly appends, so I want a store optimised for writes that partitions easily. Cassandra fits. Here is the partition key and why…". Each component should have a stated job and a reason.

</details>

## 12. Related

- Concepts: [estimation](estimation.md), [API contract design](api-design.md), [scaling from 0 to 1M users](scaling-0-to-1m.md)
- Problems: [URL shortener](../../problems/arch25/url-shortener.md) (see its 45-minute script and rubric)

## References

- Martin Kleppmann, "Designing Data-Intensive Applications", O'Reilly, 2017 (the vocabulary for trade-offs). https://dataintensive.net/
- Google Engineering Practices, design reviews and design docs (overview by a Google engineer). https://www.industrialempathy.com/posts/design-docs-at-google/
