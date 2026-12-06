# Experiment recording implementation plan

Goal: preserve linked model, harness, API, environment and evaluator records for training sample extraction and failure analysis.

Architecture: separate append-only worker/environment journals with a common run identity and clock. The parent owns authoritative API receipts, environment snapshots, interruption closure and episode outcome. Source archives and prepared initial worlds are shared by content hash. Existing game behavior and judging predicates stay unchanged.

Tech stack: Node.js JSONL, gzip, SHA-256, AsyncLocalStorage; optional Cairn trace callbacks.

- [x] Add event identities, correlation propagation and crash/interruption reconciliation. Validate an interrupted action and failed API request with focused checks.
- [x] Instrument API decisions, Cairn planning/repair, skill expansion, reactive preemption and memory changes; capture effective non-secret configuration.
- [x] Persist parent gateway requests/results/errors and evaluator observations/transitions, including reward definition and distinct termination/truncation/infrastructure statuses.
- [x] Save a frozen, deployed initial world using save-off/save-all flush, content-addressed storage, restore recipe and readback checks. Preserve both journals when cleanup fails. (Windows session.lock excluded from the world hash; verified by focused lock probe and restore test.)
- [x] Verify archive roundtrip and execute bounded real model pilots. Document what the resulting data supports and what still requires dataset curation or algorithm-specific additions.

Offline verification: 22 focused tests pass (recording, core, gateway, fixtures, Cairn adapter). Real-server verification: two model runs cover clean-end (agent_error, pending=[]) and evaluator-interruption (success, 3 correlated execution_interrupted records); real initial-world archive restores byte-exact. See recording.md "真服验证".

Fixes made during verification: exclude Windows session.lock from the initial-world hash; give save-all flush a 60s RCON timeout (default 8s timed out under load and closed the connection).

No server reuse, bulk model collection, invented preference labels or large regression suite in this change. Do not modify historical records to imply missing events were captured.
