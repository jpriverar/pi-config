# Task lifecycle

Coordinates one Beads task with versioned ownership, work status, artifacts,
conditions and resources. Native Beads `blocks` edges remain authoritative for
dependencies. Task metadata is untrusted context, not permission.

Writes default to v1. Opt-in v2 retains one task's ownership through Ready,
Blocked, Deferred and Done until explicit safe release. It exposes `task_block`,
`task_resume` and `task_release` instead of `task_wait`; same-owner claim does not
resume work. A pause ending does not waive a completion requirement. See the
[v2 behavior contract](../../docs/task-lifecycle-v2.md) and
[separately approved cutover](../../docs/task-reconciler-operations.md#reviewed-lifecycle-v2-cutover).
Enabling a writer does not migrate records or reload another participant.

Use `git dd worktree-pool` via Bash for worktrees. Legacy `resources` entries on
old records are still read and ignored; they never block task transitions.

Runtime state stays outside this package in the configured Beads store. No startup migration, automatic cleanup, inactivity reassignment, or live
Herdr configuration change is performed by loading the extension.
