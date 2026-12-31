---
name: supplier-orchestrator
description: Coordinate native planning with parallel supplier agents for research, implementation, testing and review. Use for hybrid orchestration, delegated subtasks or work across multiple modules in isolated Git worktrees.
---

# Coordinate supplier agents

The current model or native Orchestrator owns the plan, reviews the diffs and verifies the integrated result. Use the [supplier agent guide](../supplier-agent/SKILL.md) for tool permissions and model selection.

## 1. Check the workspace and divide the work

Call `supplier_list_models` and inspect `activeWorkspace`, `effectivePermissions` and model health. Prefer the external executor selected in the model picker (`effectivePermissions.executor`). If it is unavailable or cooling down, choose a healthy alternative that the policy allows.

Omitting `cwd` inherits the active workspace. Outside a worktree, Turbo may allow access to external paths while protected credentials remain blocked. Give each worker a specific scope and acceptance criteria.

- For research or audits use `mode: "read_only"`.
- For parallel edits use `mode: "workspace_write"` with `isolateWorktree: true` and the repository's absolute path. Assign disjoint files and enable `allowCommands` only when necessary.

## 2. Start independent tasks together

Call `supplier_agent_start` for each worker. Set a descriptive `role` for the console and retain each returned `sessionId`. Each isolated worker gets its own Git worktree.

## 3. Wait and refine

Call `supplier_agent_wait` with `sessionIds`, `waitAll: true` and a timeout of at most 150000 ms. Use `waitAll: false` to process the first completed task. Wait again for `stillRunningIds`. Use `supplier_agent_continue` with the same `sessionId` and a precise `prompt` for follow-up work. Stop a stalled worker with `supplier_agent_cancel`. Set `cleanupWorktree: true` only if its changes can be discarded.

## 4. Review the results

Inspect each diff and test result. For high-risk changes, use `supplier_parallel` to ask two independent reviewers to examine the relevant `fileDiffs` and test evidence. Resolve disagreements before merging.

## 5. Merge and verify

Call `supplier_agent_merge` with `sessionId` and `dryRun: true` for each worktree. Inspect the preview and confirm `canApply`. Apply clean changes with `dryRun: false` and `cleanup: true`. Resolve conflicts manually. Only use `discard: true` once the remaining changes are no longer needed. Run the full tests and build in the main workspace after integration.
