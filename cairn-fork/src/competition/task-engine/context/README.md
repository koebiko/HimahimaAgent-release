# Model context compilation (M4)

`createContextCompiler(...).prepare({kind, ownerNodeId})` returns a frozen prepared decision:

```js
{ context, modelRequest: { messages, bindings, capturedAt }, audit }
```

`context` is the existing internal protocol record. `audit` retains source IDs, revisions, freshness queries, counting metadata and omissions. Neither is serialized into the model's messages. The immutable `modelRequest.messages` array is both measured for the input budget and sent to the transport.

`model-view.js` builds the public view and `bridge/model-facts.js` expands public observations and operation receipts. Inputs are current runtime data, not journal text. The historical replay fixture is only used for regression and calibration.

The model receives:

- A short system role/task and a structured output example. Fixed task requirements are in the system brief; competition mode states the scoring objective and provides individual achievement conditions in the options.
- `trigger`, `remainingSeconds`, relevant position, reliable resources, readable observations/events/processing, related capabilities, target options and concrete exception details.
- Resource rows contain `subject`, `availableQuantity`, `inProcessQuantity`, `reservedQuantity`. Unknown/stale rows are excluded. A failed inventory read is an explicit observation gap, never zero stock. Only a verified complete inventory observation can establish an empty backpack.
- Options keep different completion/source/exit/resource requirements. Identical fields are shared; empty arrays are omitted. Zero and false remain valid data.

The view excludes protocol identity, hashes, diagnostic fields, a full response schema, separate budget and constraints copies. Internal source bindings are resolved to facility type and coordinates; unresolved facility identity is described as needing verification. Event and processing output must identify the actual subject, result and location. Batch event subjects are never inventory items.

`bindings` maps request-local readable option names to internal candidate IDs and exact target shapes. It stays inside the process. No generated target changes an existing candidate's parameters.

`audit.countingUnit` distinguishes `tokens` from `byte_upper_bound`. The default UTF-8 byte bound remains a conservative admission limit; it is not a measured tokenizer count and is excluded from token-based latency buckets. Provider usage and tokenizer calibration provide measured token counts separately.

Input packing must retain critical route differences, failure conditions and resource conflicts. Unstructured optional payloads remain in the journal. If required content cannot fit, compilation returns `context_budget_exceeded` instead of silently dropping requirements.

Verification: `node cairn-fork/scripts/test-task-engine-acceptance.js --offline M4 M5`, plus the readable-context/facts/reply offline tests. The production message replay exporter is `cairn-fork/scripts/export-model-context-replay.js`.
