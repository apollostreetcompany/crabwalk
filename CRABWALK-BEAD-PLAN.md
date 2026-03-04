# CRABWALK Bead Plan

Goal: incrementally deliver process/session summaries per exec/worker (`success`/`timeout`/`alive`/`dead`) with explorable logs, process-focused filtering, and reliable OpenClaw instrumentation for `tool_call`/`tool_result` frames.

Assumptions:
- Crabwalk keeps backward compatibility with current gateway events while new gateway instrumentation rolls out.
- OpenClaw changes ship in a separate PR/release track.
- Skill/sidecar changes are optional but strongly recommended for cleaner process metadata.

## Track A: crabwalk-only

### Bead A1 - Add canonical process outcome model
Goal
- Introduce a stable outcome model for process summaries: `success`, `timeout`, `alive`, `dead`.

Scope
- Extend local monitor types to carry normalized outcome independent of raw `exitCode/status`.
- Keep old status fields for compatibility.

Files
- `src/integrations/openclaw/protocol.ts`
- `src/integrations/openclaw/collections.ts`

Acceptance tests
1. Mapping function converts raw combinations (`running`, `exitCode`, `status`) into the four canonical outcomes.
2. Existing monitor view still renders with old persisted data.
3. `npm run build` passes.

Deploy steps
1. Merge as a no-UI, backward-compatible change.
2. Deploy to staging and confirm no runtime type errors in `/monitor`.
3. Promote to production.

### Bead A2 - Parse both legacy and modern tool event shapes
Goal
- Make Crabwalk parser resilient to both `{type: tool_use/tool_result}` and `{stream: tool, data.phase: start/result}` event shapes.

Scope
- Normalize agent tool events in one parser path before they become actions/exec events.
- Preserve existing chat-event parsing behavior.

Files
- `src/integrations/openclaw/parser.ts`
- `src/integrations/openclaw/exec-extractor.ts`
- `src/integrations/openclaw/protocol.ts`

Acceptance tests
1. Fixture for legacy tool events yields expected `tool_call`/`tool_result` actions.
2. Fixture for stream/phase tool events yields the same normalized action types.
3. `exec` extraction still works for existing payload samples.

Deploy steps
1. Merge after manual replay using collected event logs.
2. Deploy staging and validate mixed historical logs hydrate cleanly.
3. Promote to production.

### Bead A3 - Build reducer for per-exec/per-worker summary state
Goal
- Create deterministic reducer logic that emits one summary row per process execution/worker session.

Scope
- Track identity (`execId`, `runId`, optional `sessionId/sessionKey`) and lifecycle transitions.
- Resolve `alive/dead` when process sessions are killed/terminated or orphaned.

Files
- `src/integrations/openclaw/collections.ts`
- `src/integrations/openclaw/exec-extractor.ts`
- `src/integrations/openclaw/protocol.ts`

Acceptance tests
1. Sequence `started -> output -> completed(exit 0)` results in `success`.
2. Sequence with timeout metadata results in `timeout`.
3. Background process with active session remains `alive`; kill transitions to `dead`.

Deploy steps
1. Merge with data-model compatibility preserved.
2. Stage with long-running background process session smoke test.
3. Promote to production.

### Bead A4 - Persist process summaries and expandable log payloads
Goal
- Persist summary + log timeline so refresh/reconnect retains process context.

Scope
- Save/replay summary-relevant exec events without losing truncation metadata.
- Ensure hydrate path reconstitutes summary status correctly.

Files
- `src/integrations/openclaw/persistence.ts`
- `src/integrations/openclaw/collections.ts`
- `data/` format contract (existing json/jsonl files)

Acceptance tests
1. Refresh after active process run preserves status and log chunks.
2. Hydration of old `exec-events.jsonl` remains compatible.
3. Persistence clear still removes process artifacts.

Deploy steps
1. Merge and deploy staging.
2. Validate restart/rehydrate behavior on staging node.
3. Promote to production.

### Bead A5 - Add Process Browser panel (list view)
Goal
- Provide dedicated process browser separate from action graph noise.

Scope
- New panel/table listing process summaries with columns: command, worker/session, outcome, duration, last activity.
- Entry click targets detailed log explorer (next bead).

Files
- `src/components/monitor/ProcessBrowser.tsx` (new)
- `src/routes/monitor/index.tsx`
- `src/components/monitor/index.ts`

Acceptance tests
1. Browser lists process rows for both native exec frames and tool-derived process runs.
2. Counts by outcome update live.
3. Mobile and desktop layouts remain usable.

Deploy steps
1. Merge with panel default visible on desktop.
2. Stage and verify with real stream + historical hydrate.
3. Promote to production.

### Bead A6 - Add explorable process log drawer
Goal
- Make process logs explorable without opening every graph node.

Scope
- Add drawer/modal with stream tabs, timestamps, truncation markers, and copy support.
- Link from Process Browser row click.

Files
- `src/components/monitor/ProcessLogDrawer.tsx` (new)
- `src/components/monitor/ProcessBrowser.tsx`
- `src/components/monitor/ExecNode.tsx` (shared formatting helpers)

Acceptance tests
1. Clicking a process opens full log timeline with `stdout/stderr` markers.
2. Large logs remain responsive (virtualized or chunked rendering).
3. Truncated logs show explicit truncation indicators.

Deploy steps
1. Merge after manual performance check with large logs.
2. Deploy staging and validate memory usage is stable.
3. Promote to production.

### Bead A7 - Process-only filtering in graph and action stream
Goal
- Implement "process browser filtering (not every tool call)".

Scope
- Add filter mode to hide non-process tool calls/results in graph/action stream.
- Keep optional "show all tools" toggle for debugging.

Files
- `src/components/monitor/ActionGraph.tsx`
- `src/components/monitor/ActionNode.tsx`
- `src/routes/monitor/index.tsx`
- `src/components/monitor/SettingsPanel.tsx`
- `src/components/monitor/MobileMonitorToolbar.tsx`

Acceptance tests
1. In process-focused mode, only process/exec-related tool nodes are displayed.
2. Session selection + graph layout remain stable after filter toggles.
3. Switching back to all-tools mode restores full action stream.

Deploy steps
1. Merge with default mode set to process-focused.
2. Stage and verify toggling does not break graph selection/state.
3. Promote to production.

### Bead A8 - Surface summary KPIs and clear/archive controls
Goal
- Expose high-signal KPIs for process health and cleanup actions.

Scope
- Header/mobile counters for `success`, `timeout`, `alive`, `dead`.
- Add clear/archive semantics for completed/dead rows.

Files
- `src/routes/monitor/index.tsx`
- `src/components/monitor/MobileMonitorToolbar.tsx`
- `src/integrations/openclaw/collections.ts`

Acceptance tests
1. KPI counters update in real time and after hydrate.
2. Clear/archive removes only terminal outcomes.
3. Existing "clear completed" behavior remains functional or is superseded cleanly.

Deploy steps
1. Merge and deploy staging.
2. Validate desktop/mobile parity.
3. Promote to production.

## Track B: openclaw PR

### Bead B1 - Ensure monitor clients can register for tool event streams
Goal
- Make gateway registration of tool-event recipients work for monitor clients that did not initiate the run.

Scope
- Extend recipient registration strategy beyond run-originating connection.
- Keep session scoping to avoid cross-session leakage.

Files
- `openclaw: src/gateway/server-methods/chat.ts`
- `openclaw: src/gateway/server-methods/agent.ts`
- `openclaw: src/gateway/server-chat.ts`
- `openclaw: src/gateway/protocol/client-info.ts`

Acceptance tests
1. Monitor client with tool-events capability receives tool events for in-flight runs in subscribed session after reconnect.
2. No tool events leak across unrelated sessions.
3. Existing webchat/control UI behavior remains unchanged.

Deploy steps
1. Merge OpenClaw PR and cut pre-release gateway build.
2. Upgrade staging gateway and run Crabwalk monitor smoke test.
3. Roll out gateway release to production before enabling dependent Crabwalk features.

### Bead B2 - Emit normalized `tool_call`/`tool_result` envelope for exec/process
Goal
- Guarantee event payloads expose stable fields Crabwalk can parse without fragile heuristics.

Scope
- For `exec`/`process` tool phases, include normalized fields (`type`, `name`, `input`, `result`, `sessionId`, `status`, `exitCode`, timeout flags).
- Maintain backward-compatible payloads for existing consumers.

Files
- `openclaw: src/gateway/server-chat.ts`
- `openclaw: src/gateway/protocol/schema/agent.ts`
- `openclaw: src/gateway/protocol/schema/protocol-schemas.ts`

Acceptance tests
1. Tool start emits normalized `tool_call` envelope.
2. Tool result emits normalized `tool_result` envelope with process outcome fields.
3. Non-exec tools keep previous behavior.

Deploy steps
1. Merge OpenClaw PR and publish release notes with payload contract.
2. Update staging gateway and replay process-heavy sessions.
3. Roll out production gateway.

### Bead B3 - Include monitor-safe result fields when verbose is not full
Goal
- Preserve security/safety defaults while still giving monitor clients enough structured data for process summaries.

Scope
- Keep redaction of full tool output by default.
- Add minimal monitor-safe result metadata for exec/process (`running/completed/timedOut/exitCode/sessionId/outputPreview`).

Files
- `openclaw: src/gateway/server-chat.ts`
- `openclaw: src/gateway/server-chat.agent-events.test.ts`

Acceptance tests
1. With verbose `off/on`, monitor client still gets enough fields to compute summary state.
2. Full output remains gated behind existing verbose/full rules.
3. Regression tests for existing redaction behavior pass.

Deploy steps
1. Merge OpenClaw PR with explicit changelog notes.
2. Deploy staging and confirm Crabwalk no longer depends on brittle text parsing.
3. Promote to production.

### Bead B4 - Document and lock contract with tests/docs
Goal
- Treat tool event frames as a versioned contract.

Scope
- Add docs and gateway tests for process-related tool frame examples.
- Add a compatibility note for monitor clients.

Files
- `openclaw: src/gateway/server-chat.agent-events.test.ts`
- `openclaw: docs/gateway/protocol.md`
- `openclaw: docs/gateway/tools-invoke-http-api.md`

Acceptance tests
1. Contract tests assert required fields for normalized process tool frames.
2. Docs include examples for `tool_call` and `tool_result` exec/process payloads.
3. CI passes in OpenClaw gateway suite.

Deploy steps
1. Merge docs/tests with same release train as B2/B3.
2. Tag gateway release used by Crabwalk staging/prod.
3. Announce migration window for monitor consumers.

## Track C: skill/sidecar

### Bead C1 - Update skill/sidecar contract to emit structured process outcomes
Goal
- Reduce ambiguous plain-text tool results by steering skill/sidecar tool wrappers to return machine-readable process metadata.

Scope
- Update Crabwalk skill docs to prefer structured `exec/process` result payloads.
- If sidecar/tool wrapper exists, align output schema with gateway contract fields.

Files
- `public/skill.md`
- `public/skill.json`
- `sidecar repo (if applicable): process/exec tool wrapper module + schema docs`

Acceptance tests
1. Skill instructions include explicit structured-result requirements for process tools.
2. Sidecar wrapper returns `status`, `exitCode`, `timedOut`, `sessionId`, and output preview consistently.
3. Crabwalk parser handles sidecar outputs without regex fallback for happy path.

Deploy steps
1. Publish updated skill metadata/docs.
2. Roll sidecar update in staging and validate monitor summaries.
3. Roll sidecar update to production.

## Suggested rollout order
1. A1-A4 (data contracts + parsing + persistence)
2. B1-B3 (gateway instrumentation)
3. A5-A8 (browser/filter/log UX)
4. B4 + C1 (contract hardening + skill/sidecar alignment)

## Exit criteria
- Crabwalk shows per-process summary rows with canonical outcomes (`success/timeout/alive/dead`).
- Logs are explorable from a dedicated process browser.
- Process-focused filtering removes non-process tool noise by default.
- OpenClaw gateway reliably emits parseable exec/process `tool_call`/`tool_result` frames consumed by Crabwalk without brittle heuristics.
