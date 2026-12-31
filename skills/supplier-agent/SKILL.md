---
name: supplier-agent
description: Use the supplier_models MCP tools for direct answers, independent reviews, and third-party agents with web, file and command tools. Applies to explicit requests for supplier models and to enabled review or swarm policies.
---

# Working with supplier models

Use `supplier_list_models` to check model references, health, cooldowns and the current policy. Follow the user's explicit choice. When automatic collaboration is enabled, select suitable models without asking the user to assign each task.

- With `blindReviewMix`, choose two or three complementary reviewers for architecture, code review, difficult debugging or high-risk changes. Use `supplier_parallel`, compare the evidence and resolve disagreements yourself. Skip unnecessary reviews for simple questions.
- With `swarmMix`, combine native and supplier agents for `/swarm` and `run_workflow`. Give workers distinct scopes. Use the [orchestration guide](../supplier-orchestrator/SKILL.md) for parallel edits.
- Follow `blindReviewPreferred` or `swarmPreferred` in order, skipping unavailable or cooling models. Only use models in `excludeFromAutoMix` when the user names them explicitly.

## Choose the call

| Tool | Use |
|---|---|
| `supplier_ask` | Ask one model to translate, summarize or review text without tools. |
| `supplier_parallel` | Give several models the same prompt. Set `quorum` if a subset of successful answers is sufficient. |
| `supplier_agent_run` | Run a short tool task synchronously. Defaults to 30 rounds and 150 seconds. |
| `supplier_agent_start` | Start a background task and retain its `sessionId`. The default deadline is 300 seconds. |
| `supplier_agent_wait` | Wait for all workers or set `waitAll: false` to return after one finishes. |
| `supplier_agent_status` | List sessions or inspect one session's tool trace and file diffs. |
| `supplier_agent_continue` | Send a follow-up prompt to an existing session. |
| `supplier_agent_merge` | Preview, apply or discard worktree changes. |
| `supplier_agent_cancel` | Stop a running task. Only request cleanup if the changes can be discarded. |

For tasks expected to exceed two minutes, start asynchronously and wait in intervals of at most 150000 ms. Pass `stillRunningIds` to the next wait. Do not start duplicate workers.

## Permissions and verification

- For local tasks, pass an absolute workspace path as `cwd`. For web-only work, set `cwd` to an empty string and `allowExternalPaths` to false. Web tools include `web_search` and `web_fetch`.
- Use `read_only` for inspection with `list_dir`, `find_files`, `search_files` and `read_file`. Use `workspace_write` for authorized `write_file`, `edit_file` or `delete_file` operations. Enable `allowCommands` only when `run_command` is needed.
- Keep native agents from editing the same files concurrently. Inspect `filesModified` and `fileDiffs` and verify results independently.
- Never send Antigravity credentials, tokens or unrelated secrets to a provider.
