# Serialization and schema evolution

> Module 2: Databases and data modelling · Depth: standard · Used in: message broker, notification system, CDC pipeline, event sourcing, any service-to-service API

**In one line:** pick a data format whose schema can change without breaking readers and writers that run different versions at the same time, and change it in small additive steps.

## 1. The problem it solves

In a real system, old and new code always run side by side: during a rolling deploy, in mobile apps users never update, and in Kafka topics that hold messages written months ago. If version 2 of a service writes data that version 1 cannot read, or the reverse, things break in production, often silently. Choosing a format with clear evolution rules, and knowing the safe sequence of changes, prevents that. Interviewers raise it when you put events on a queue or design an API that many clients use.

## 2. Intuition

A form at a government office gets a new optional box, "mobile number". Old forms without the box are still accepted, and clerks who were trained on the old form just ignore the new box. That is a compatible change. Renaming "surname" to "family name" overnight, so clerks reject every old form, is a breaking one.

## 3. How it works

### Compatibility, in both directions

- **Backward compatible:** new code can read data written by old code. Needed to read old database rows and old messages.
- **Forward compatible:** old code can read data written by new code. Needed during rollouts and rollbacks, and for slow-updating clients.
- **Full compatibility:** both. Aim for this for anything shared.

Step through a compatible change and a breaking one during a rolling deploy:

<!-- anim: schema-rollout -->

### The formats

| Format | Schema | Size and speed | Evolution rules | Common use |
| --- | --- | --- | --- | --- |
| JSON | Optional (JSON Schema) | Text, verbose, slower to parse | By convention: ignore unknown fields, treat missing as default | Public APIs, config, logs |
| Protocol Buffers | `.proto` file; fields identified by number | Compact binary, fast | Add fields with new numbers; never reuse or change a number's type; removed numbers are reserved | gRPC, internal services, storage |
| Avro | Schema in JSON; writer's schema resolved against reader's | Very compact (no field tags in data) | Fields need defaults to be added or removed compatibly; resolved by name | Kafka with a schema registry, Hadoop |
| Thrift | IDL with numbered fields | Compact binary | Like Protobuf | Older internal RPC systems |
| Language-native (Java serialization, pickle) | Tied to one language and class layout | Varies | Fragile; security risks | Avoid across services |

### Why field numbers matter (Protobuf)

```protobuf
message User {
  int64  id    = 1;
  string email = 2;
  string phone = 3;   // added later: old readers skip unknown field 3
  reserved 4;         // was "fax"; the number can never be reused
}
```

Binary formats store the field number, not the name, so renaming a field in the `.proto` file is safe on the wire, but changing a number or reusing an old one corrupts data silently.

### Schema registry

For Kafka and other event streams, producers register each schema version in a **schema registry**, which rejects incompatible changes according to a chosen rule (backward, forward or full). Each message carries a small schema ID, so consumers can fetch the exact writer schema.

```mermaid
sequenceDiagram
    participant P as Producer v2
    participant SR as Schema registry
    participant K as Kafka topic
    participant C as Consumer v1
    P->>SR: register User v2 (adds optional phone)
    SR-->>P: compatible, schema id 42
    P->>K: [id 42][binary record]
    K->>C: record
    C->>SR: get schema 42 (cached after first time)
    SR-->>C: writer schema v2
    Note over C: resolve v2 data against its v1 reader schema: phone ignored
    P->>SR: register v3 (renames email)
    SR-->>P: rejected: not compatible
```

### The safe way to make a breaking change (expand and contract)

1. **Expand:** add the new field or column, optional, with a default.
2. **Dual write:** new code writes both old and new fields.
3. **Backfill:** copy existing data into the new field.
4. **Migrate readers** to the new field, deploy by deploy.
5. **Contract:** stop writing the old field, then remove it once nothing reads it.

Each step is a separate deploy that can be rolled back safely. The same pattern works for database columns, API fields and event schemas.

## 4. Variants and trade-offs

| Choice | Pros | Cons |
| --- | --- | --- |
| JSON everywhere | Human-readable, universal | Larger, slower, no enforced schema, easy to break silently |
| Protobuf | Small, fast, typed, good tooling | Needs code generation; not human-readable |
| Avro with a registry | Smallest; compatibility checked centrally | Needs the registry to be available; more moving parts |
| Schema-on-read (store raw, interpret later) | Flexible for analytics | Every reader handles every version |

## 5. Numbers to remember

- Protobuf and Avro messages are often several times smaller than the equivalent JSON, and much faster to parse.
- Plan for at least two versions live at once during any deploy, and many more for mobile clients and long-retention topics.

## 6. Failure modes

- **Renaming or retyping a field in place:** old readers break or read garbage.
- **Reusing a Protobuf field number:** old data is decoded as the wrong field, silently.
- **Required fields:** making a field required means it can never be removed. Protobuf 3 removed required fields for this reason.
- **Strict JSON parsers that reject unknown fields:** every additive change becomes a breaking one.
- **Database migrations that lock tables:** adding a column with a default, or an index, can lock a big table in some engines. Use online migration tools (gh-ost, pt-online-schema-change) or engines with instant column adds.

## 7. In the interview

**When to bring it up:** when you introduce a queue or event stream, a public API, or long-lived stored records.

**30-second version:** "Events on Kafka are Avro, registered in a schema registry set to full compatibility, so producers can only add optional fields with defaults. Consumers ignore fields they don't know. Any real breaking change goes through expand and contract: new field, dual write, backfill, move readers, remove the old field."

**Follow-ups:** What happens to a consumer replaying six-month-old events? How do you rename a column on a 2 TB table without downtime? Why not just version the topic?

## 8. Practice

<details><summary>Q1. You need to change a price field from an integer number of cents to a decimal with a currency. How do you roll this out across services and a Kafka topic?</summary>

Expand and contract. Add a new field (amount_decimal plus currency) as optional, keep writing cents too (dual write), and backfill or derive the new field for old events in consumers. Move each consumer to the new field and deploy. Once all consumers read the new field and old events have aged out of retention (or been migrated), stop writing cents and mark its field number reserved.

</details>

<details><summary>Q2. Why do mobile apps make API evolution harder than server-to-server calls?</summary>

You cannot force users to update, so apps from a year or more ago keep calling your API. Every response must remain readable by old app versions (forward compatibility from the server's point of view), and old request shapes must still be accepted. Teams keep old fields and versions for a long time, track usage by app version, and use minimum-supported-version prompts only as a last resort.

</details>

## 9. Related

- Concepts: [API contract design](../01-foundations/api-design.md), [Kafka](../05-async-events/kafka.md), [event sourcing and CQRS](../05-async-events/event-sourcing-cqrs.md), [SQL vs NoSQL](sql-vs-nosql.md)
- Problems: message broker, CDC pipeline, notification system

## References

- Protocol Buffers documentation, "Updating a message type". https://protobuf.dev/programming-guides/proto3/#updating
- Apache Avro specification, "Schema resolution". https://avro.apache.org/docs/current/specification/
- Confluent documentation, "Schema evolution and compatibility". https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html
- Kleppmann, "Designing Data-Intensive Applications", chapter 4. https://dataintensive.net/
