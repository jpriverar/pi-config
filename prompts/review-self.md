---
description: Review your own change with fresh-context correctness and quality reviewers
argument-hint: "<PR-URL, or branch and base of a change you authored>"
---

Self-review this change before handing it back:

$ARGUMENTS

You authored this change, so your context is anchored on its reasoning; do not review it yourself. Use your subagent tool to start two fresh-context reviewers in parallel and give each only:

- the review target: the PR URL, or the repository path, branch and base branch;
- the original request and acceptance criteria, quoted from the user or task. Leave out your implementation summary, design rationale and validation claims.

Instruct one reviewer to apply the `correctness-review` skill inline and the other to apply the `thermo-nuclear-code-quality-review` skill inline. Each review is read-only: no edits, external posts or further delegation. Ask each for findings with file and line references.

When both return, check every finding against the code. Fix the confirmed ones, and if a fix is material, run this self-review once more. Then report what you fixed, which findings you rejected and the code fact that disproves each, and which remain open. Never drop a finding silently.
