# Claude review skills

A standalone, content-only Claude plugin. It has no MCP server, hooks, task store, or dependency on the task-lifecycle plugin.

## Use

- `/reviews:review <PR URL or review target>` — correctness, intended behavior and validation evidence.
- `/reviews:review-quality <PR URL or review target>` — strict maintainability and structural simplification.

Both commands review inline in the current conversation, without spawning subagents. A review does not authorize edits, external posts, merge, or deployment. Existing Claude permissions still govern tools.

The bundle copies the shared `correctness-review`, `thermo-nuclear-code-quality-review`, and `explaining-technical-work` skills unchanged. It includes their PR evidence/reference documents, but does not register the development workflow as a skill. Commands come from the existing `prompts/review*.md` files; the build only qualifies the target skill name with `reviews:`. Edit those canonical sources, not generated copies.

## Build and install

Node 22+ and Claude Code are required. Build a release into a fresh, stable directory outside any temporary worktree:

```sh
npm run build:claude-reviews -- "$HOME/.local/share/claude-reviews/marketplace"
claude plugin validate "$HOME/.local/share/claude-reviews/marketplace/plugins/reviews"
claude plugin marketplace add "$HOME/.local/share/claude-reviews/marketplace"
claude plugin install reviews@jp-reviews --scope user
```

Reload plugins or restart Claude to discover the commands. `build.json` records the source revision, dirty state, and content digest.

```sh
npm run test:file -- tests/claude-reviews-packaging.test.ts
```

The existing task-lifecycle installation is not modified. Its older companion skill copies remain compatible; explicit review commands here target the `reviews:` namespace. To roll back, disable or uninstall only `reviews@jp-reviews` with Claude’s plugin manager.
