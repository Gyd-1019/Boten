# Baton

Baton is a local-first desktop control plane for AI-assisted software delivery. Phases 1 and 2 provide the Electron foundation, validated hot configuration, event-backed SQLite projections, agent execution, and an assignment-scoped local callback gateway.

## Development

Use Node.js 24 or newer.

```powershell
npm install
npm run dev
```

Run validation and production builds with:

```powershell
npm run typecheck
npm test
npm run build
```

## Native SQLite isolation

`better-sqlite3-electron` is an npm alias installed as the Electron main-process dependency. Vitest maps that import to the separate `better-sqlite3` development dependency, so tests never load or rewrite the Electron package directory. Both package copies ship platform prebuilds using Node-API; the package install and normal build keep those files intact, and electron-builder native rebuilding is disabled. The optional `native:rebuild:electron` command explicitly rebuilds only the Electron alias and requires a working C++ toolchain for the current platform.

The CI matrix runs on each target operating system and architecture so npm selects the matching prebuild. It covers Windows x64, macOS x64/arm64, and Linux x64.

## Phase 1 boundaries

- SQLite is opened only in the Electron main process. Every connection enforces WAL, foreign keys, and a 5000 ms busy timeout.
- Domain events and their project/ticket projections are committed in one transaction. The event ledger rejects updates and deletes.
- Configuration is strict Zod-validated JSON with monotonic revisions and directory watching. Export omits credential references; secrets are stored only through Electron safeStorage when OS-backed encryption is available, otherwise only in memory.
- The renderer receives a narrow typed API through contextBridge and does not access Node.js, SQLite, or credential storage directly.
- The setup page demonstrates config read/write and revision broadcasts, migration status, and project create/list IPC.

## Phase 2 execution

- Configure an agent CLI in the desktop app and probe its executable before creating an assignment. Observe-mode projects require approval; Auto projects start work when capacity is available. Off-mode projects do not execute agents.
- Every ticket uses one `baton/<ticket-id>` Git branch and worktree under `.baton-worktrees`; its sequential subtasks and retries reuse that isolated checkout. Review the resulting worktree and handoff before merging it yourself.
- Headless agents stream bounded, credential-redacted output. PTY agents support interactive terminal input and resizing. Cancellation and shutdown terminate the agent process tree and persist the assignment outcome.
- The callback gateway binds to `127.0.0.1` on an ephemeral port. Each running assignment receives a short-lived token limited to its progress, ask, result, and escalation endpoints. `sa-cli` provides these operations to the agent process; raw terminal output is not sent to a Router.
- Handoffs include a Git diff summary, configured build and test results, duration, exit status, and only costs explicitly reported by the agent. An unreported cost remains unknown.
- Docker execution is optional. It mounts the assignment worktree and a temporary callback spool, drops container capabilities, and does not pass host credentials into the container. Worktree mode still runs with the current operating-system account's permissions; neither mode currently disables network access by default.

Docker container execution requires a running local Docker daemon. The automated checks cover the headless assignment lifecycle, worktree isolation, callback authorization and round-trips, handoff persistence, terminal input, and cancellation. Run the desktop app with `npm run dev` to load Electron's native SQLite module and exercise the renderer-to-main IPC path.

## Phase 3 routing and review

- Automatic assignments use the configured Router API or read-only Codex CLI to produce a schema-validated plan of up to 20 ordered subtasks. Enabled Fast-Path rules can directly select a tier without a Router request.
- The T1-T4 matrix selects ordered enabled Agent candidates and captures the Agent, model, reasoning effort, configuration revision, and optional budget in each assignment snapshot. Route budgets are not hard runtime caps; if an Agent omits cost reporting, actual spend remains unknown and the limit cannot be verified. Tier and project governance determine whether a queued assignment starts automatically or waits for explicit approval.
- Failed attempts retain their worktree and handoff evidence. The configured failure threshold controls same-tier retries; later failures can advance one tier at a time until the escalation ceiling or T4 is reached. Costs remain unknown unless explicitly reported by the Agent.
- After each handoff, the Router may adjust only queued subtasks and suggest one repository experience rule. Suggestions remain pending and are injected into future Router and Agent prompts only after a person approves them.
- Router API requests have a 90-second timeout and schema-validated JSON responses. The CLI option is restricted to Codex, runs from a temporary directory in read-only sandbox mode, and is not treated as a tested external model integration without credentials and a local CLI.

## Phase 4 workbenches and releases

- The Operations room creates routed tickets, approves queued work, streams Agent output, answers Agent questions, cancels or escalates assignments, and reviews persisted handoffs.
- Diff review reads changes from the assignment worktree. Applying a reviewed patch is an explicit operator action; it is staged in the project repository, never committed automatically. Project changes or a moved base branch block application.
- Router Studio edits Router transport and prompts; Agents and routes configures CLI profiles, governance, T1-T4 candidates, Fast-Path rules, and escalation limits. Experience and efficiency separates pending rule approval from assignment-derived outcome metrics.
- CI builds the Windows NSIS installer, macOS DMG for x64 and arm64, and Linux AppImage. Each platform runner launches its packaged app, verifies configuration and migration state through IPC, and visits all four workbenches; Linux uses Xvfb. The installable artifacts are uploaded for 14 days.
- Release packages are unsigned because signing credentials are not configured; macOS notarization is not enabled.
- Run `npm run package:dir` for a local unpacked build, or use `npm run dist:win`, `npm run dist:mac:x64`, `npm run dist:mac:arm64`, or `npm run dist:linux` on the matching platform. The launch smoke check requires a completed platform package build and runs as `npm run smoke:desktop`.

The startup smoke check uses a temporary user-data directory and verifies that Electron initializes its services, renders configuration and migration data returned through IPC, and displays the primary content surface in each workbench. It does not configure external Agent CLIs or LLM credentials, so it is not a substitute for a live model integration test.
