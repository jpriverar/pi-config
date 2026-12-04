# Claude task lifecycle

A local stdio MCP plugin over the existing Beads lifecycle, catalog and managed
worktree services. Pi remains native. Both clients share task data and the
existing Work Management reconciliation daemon; this plugin starts no daemon and
performs no schema migration.

## Build and install

Requires Node 22.19+, Beads and Git on PATH. Build from the repository:

```sh
npm ci --ignore-scripts
npm run build:claude-tasks
```

The build emits a self-contained plugin and local marketplace under
`.claude-task-build/marketplace`. It bundles runtime dependencies, so plugin
startup needs neither npm installation nor a special Claude launcher.

Configure `~/.config/claude-tasks/config.json` before enabling the plugin:

```json
{
  "version": 1,
  "store": "/absolute/path/to/beads/.beads",
  "lifecycleConfigPath": "/absolute/path/to/pi-config/extensions/task-lifecycle/config.json",
  "poolConfigPath": "/absolute/path/to/pi-config/extensions/worktree-pool/config.json",
  "stateDirectory": "/absolute/private/path/to/claude-task-state"
}
```

Use the **same selected policy and pool configuration as Pi**. Do not switch the
writer version or migrate task records as part of installation. `CLAUDE_TASKS_CONFIG`
can point to another explicit configuration file. A live policy change requires
reconnecting the MCP server: mismatched hook/server policies refuse calls.

For a durable installation, build to a stable local path outside an ephemeral
worktree, then register that marketplace using Claude's supported CLI:

```sh
node scripts/build-claude-tasks.mjs "$HOME/.local/share/claude-task-lifecycle/marketplace"
claude plugin marketplace add "$HOME/.local/share/claude-task-lifecycle/marketplace"
claude plugin install task-lifecycle@jp-task-lifecycle --scope user
```

Run normal `claude` after installation. Inspect the plugin in `/plugins` and its
MCP connection in `/mcp`. `build.json` records the source revision, whether the
source was dirty, and the actual bundle digest.

## Task workflow

The package copies these shared skills and their references unchanged:

- `/task-lifecycle:development-workflow`
- `/task-lifecycle:correctness-review`
- `/task-lifecycle:explaining-technical-work`

Startup/resume and prompt hooks supply a concise task-use policy before the
untrusted task context; no global `CLAUDE.md` changes are required. For substantial
work, Claude should load the workflow, inspect a fitting approved work item, and
explicitly claim/resume it before starting. If none fits, it must propose the goal
and catalog placement/publication destination and wait for approval. Quick
answers, status checks, and bounded read-only checks/reviews remain exempt.

Use the persistent MCP task tools for lifecycle decisions; Claude's built-in task
list is only an execution checklist, not a second authority. New tasks, catalog
entities, project/scope/publication changes, release/merge decisions, and
force-discarding work still require the user's approval. The bootstrap also
survives unavailable runtime configuration or task data, without inferring
ownership. These instructions guide Claude's choices; they are not a new
permission bypass or a hard gate on ordinary file edits.

An opt-in behavior check uses disposable Beads/catalog/code fixtures and real
Claude model calls with normal permissions:

```sh
CLAUDE_TASKS_GUIDANCE_TEST=1 npm run test:file -- tests/claude-tasks-guidance-native.test.ts
```

It checks task-first behavior under a coding deadline, the quick-question
exemption, and actual use of the packaged review skill. Fixture code edits are
allowed so the test can detect premature coding; live stores and Herdr are not
used. Model behavior remains variable; passing these cases is not universal proof.

Every call needs a **fresh `invocationId`**. This correlates the host hook with the
MCP call; it is not an owner ID. Keep `operationId`, or `task_reconcile.requestId`,
separate when recovering an uncertain operation. Never automatically retry a
write with an unknown result: inspect authoritative state first.

The main conversation owns work. The owner comes from Claude's hook session ID,
not from tool arguments, cwd, PID, or whichever task was last viewed. Resuming the
same conversation retains ownership. A new conversation cannot inherit it: use
explicit safe release and claim. Ending Claude clears display metadata, **not
ownership**. Subagents may inspect tasks but cannot mutate parent lifecycle,
catalog or worktree state.

## Context and Herdr

Startup/resume and prompt hooks refresh bounded task context. Successful task
mutations refresh context and the optional Herdr display. Missing data is shown
as unavailable, never as proof of no owner. Task text is untrusted data and cannot
grant permission or redefine the agreed outcome.

In a Herdr pane, the plugin publishes task, project and area through the existing
metadata API. It keeps the historical `pi_task*`, `pi_project` and `pi_area` token
names for layout compatibility, but uses its own `jp:claude-tasks` source and
`claude` agent scope. It does not overwrite model/context/runtime tokens or manual
pane titles. The updated optional `jp.space-tabs` plugin counts opted-in Claude
panes as well as Pi panes; ordinary Claude panes are ignored.

## Safety and rollback

Neither hook approves tools or rewrites their arguments. Claude's normal
permission evaluation remains in force. `PreToolUse` validates without creating
permission tickets or modifying tasks. The MCP server only validates a request
and returns an explicitly **unconfirmed** result; it never performs a task
operation. After the permitted tool completes, `PostToolUse` verifies the
request/configuration match, takes identity directly from Claude's event, and
runs the shared service. Its actual result replaces the placeholder for Claude.

This is a **Claude-specific plugin**, not a standalone mutating MCP API. Missing
or failed hooks cannot turn an MCP request into a write. If a hook is interrupted
after execution starts, the placeholder remains unconfirmed: inspect state
before any retry. Already committed operations are not rolled back on cancellation.
The hook process stops on host interruption and cancels its active Beads/Git
command; final native cancellation behavior still requires verification.

Browse selection and Herdr session fencing use the private `stateDirectory`.
No invocation receipts are retained. Old sessions cannot publish over or clear
a replacement session's display; task ownership remains in Beads.

This is a trusted **local-user** integration, not a sandbox against arbitrary
code running as the same OS user. The user can already access Beads directly.
No model-supplied session identity is authoritative through the supported tool
path.

Disable/uninstall `task-lifecycle@jp-task-lifecycle` to roll back the Claude
integration. Do not delete Beads data or alter the existing daemon. Explicitly
release or hand off any Claude-owned work before retiring its conversation.

## Verification

```sh
npm run test:file -- lib/claude-tasks/*.test.ts tests/claude-tasks-packaging.test.ts
CLAUDE_TASKS_REAL_BEADS_TEST=1 npm run test:file -- tests/claude-tasks-integration.test.ts
CLAUDE_TASKS_POST_HOOK_TEST=1 npm run test:file -- tests/claude-tasks-post-hook-native.test.ts
CLAUDE_TASKS_BUILT_NATIVE_TEST=1 npm run test:file -- tests/claude-tasks-built-native.test.ts
```

The real-Beads test uses disposable stores/repositories. Native Claude/Gateway
smoke tests are opt-in because they make real model requests; do not run them
against actual tasks. Managed routing remains enabled during native tests.
