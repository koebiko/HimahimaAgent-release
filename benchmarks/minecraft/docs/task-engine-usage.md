# Task Engine entry

The `task-engine` agent is an opt-in entry for `07_iron_pickaxe` and `13_workshop`. It reads each structured goal from `taskEngineGoals[task.id]` and validates that the goal matches the task through the public task-engine contract. It does not derive a goal from the natural-language task description or hidden fixture data.

## Prepare a separate local config

Keep the existing experiment config unchanged. Copy the example to a separate file, then fill in the local Java, server jar, and stopped template paths:

```powershell
Copy-Item benchmarks/minecraft/config.example.json benchmarks/minecraft/config.task-engine.local.json
```

For this new config:

- Model calls and replans have no count limit; the run deadline is the stopping condition. `maxModelCalls` is retained as a protocol compatibility field and the live CLI sets it to the maximum safe integer.
- Delete `actionInterface`. The CLI continues to reject that field outside `api-model` runs.
- Keep the two public `taskEngineGoals`, `taskEngineLimits`, and `modelBilling: "provider"` entries from the example, or edit them to another contract-valid configuration. Each task must retain its matching public goal.
- `modelBilling` applies only to `task-engine`. Existing agent billing behavior is unchanged. The default when omitted is `provider`.
- For `modelBilling: "local"`, the worker checks the actual `DEEPSEEK_BASE_URL` from the Cairn runtime configuration and accepts only `localhost`, `127.0.0.1`, or `::1`. Set this only when that URL points to a local service.
- With `maxModelCalls: 0`, the worker does not load model dependencies, initialize a model client, or require an API key. With `maxModelCalls: 1`, the single request keeps its usage metrics; local billing records monetary cost as zero. Provider billing continues to use the existing provider cost guard.

The example config includes both supported goals:

- `07_iron_pickaxe` → `obtain-iron-pickaxe`
- `13_workshop` → `workshop-boots`

## Commands

Planning is offline and does not require a config file:

```powershell
node benchmarks/minecraft/cli.js --plan --agents task-engine --tasks 13_workshop,07_iron_pickaxe
```

When the separate config and local runtime paths are ready, the live command is:

```powershell
node benchmarks/minecraft/cli.js --live --agents task-engine --tasks 13_workshop,07_iron_pickaxe --config benchmarks/minecraft/config.task-engine.local.json
```

This command is documented for a later run; this entry change does not start a live task or deploy anything. Live setup still uses the existing stopped template, resource lock, independent evaluator, and serialized run flow.

## Runtime evidence

Each run writes `runtime/<run-id>/agent-report.json`. The task-engine portion includes its controller version, public goal, limits, status/reason, actual model call count, `exceptionFingerprints`, and `nodeTracePath`. While running, the node trace points to the JSONL journal; after shutdown, both `nodeTracePath` and `journalFile` point to the archived compressed journal containing node events. The task-engine deadline is calculated after gateway and scene activation using the runner's already-consumed task time, so worker startup does not reset the task budget.
