# merge-queue

Stateless, rebase-based GitHub Actions merge queue with 2-phase transaction locking (`merge-queue: preparing`) and `patch-id` / zero-context (`u0`) conservation guard, adapted from [howdycom/merge-queue](https://github.com/howdycom/merge-queue) (MIT).

## Design

- **2-phase transactional lock (`preparing_label`)**: A PR enters the queue with both `ready_label` and `preparing_label` (`merge-queue: preparing`) to acquire an exclusive FIFO transaction lock on `target_branch` before fixing CI or capturing evidence:
  - **Acquire & auto-rebase**: When dequeued, the queue attaches `processing_label` and immediately rebases the PR onto latest `target_branch` (`git rebase` + `git push --force-with-lease`), skipping `verify_patch_id` (`u0`) and never merging or arming `--auto`.
  - **In-transaction resilience**: While `preparing_label` stays on the in-flight PR, CI failures (`check-completion`) do not evict, `synchronize` pushes keep `processing_label`, advances to `target_branch` auto-rebase the branch in place, and rebase conflicts abort cleanly while keeping the transaction lock (`processing_label` + `ready_label` + `preparing_label`), disarming `--auto` if enabled, and posting a deduplicated `<!-- merge-queue:conflict head=<sha> -->` comment listing conflicting files (without adding `requires_action_label` or dequeuing the next PR). Authoritative git ancestry (`git merge-base --is-ancestor`) is verified before trusting GitHub's `CONFLICTING`/`DIRTY` cache so an already up-to-date branch never receives a false conflict marker or eviction.
  - **Commit**: Removing `preparing_label` triggers `dequeue` while `processing_label` is still held — the queue verifies git ancestry (enforcing `verify_patch_id` / `u0` if `target_branch` moved), merges (via `--auto` or direct merge), and immediately dequeues & auto-rebases the next PR.
  - **Rollback & lease timeout**: Closing the PR or removing `ready_label` releases `processing_label` and advances the queue immediately; if no activity (`max(processing_label time, head commit committedDate, latest <!-- merge-queue:keepalive --> comment time)`) occurs for `>= stale_after_minutes`, the watchdog evicts the timed-out transaction (`reason=stale-transaction`) and dequeues the next PR. Active coordinators can post a `<!-- merge-queue:keepalive -->` PR comment to renew the lease before multi-repo commit.
  - **Plain PRs**: PRs labeled with `ready_label` without `preparing_label` auto-commit in a single phase.
- **True `git rebase` + `git push --force-with-lease`**: Replaces GitHub's merge-commit `update-branch` endpoint. Before rebasing, disarms auto-merge so GitHub can never merge an outdated head.
- **`patch-id` / `u0` conservation guard**: Computes canonical `patch-id` and zero-context (`u0`) `patch-id` before and after rebase (matching `tally`'s `gh-contract` algorithm). On committed/plain PRs with `verify_patch_id: true` (default), refuses to push and evicts if both `patch-id` and `u0` diverge; skipped while `preparing_label` is present.
- **Zero state branch / zero `state.json`**: All coordination state is read directly from GitHub:
  - In-flight PR: open PR targeting `target_branch` carrying `processing_label` (strongly-consistent REST issues query).
  - Watched SHA: live `headRefOid`.
  - Stale clock: `max(latest processing_label timeline event, head commit committedDate, latest <!-- merge-queue:keepalive --> comment for preparing PRs)`.
  - Cancelled-check rerun budget: authoritative `run_attempt` from `repos/{repo}/actions/runs?head_sha=<sha>`.
- **Deterministic FIFO**: Ready PRs (with or without `preparing_label`) are ordered by latest `ready_label` timestamp (fallback `createdAt`, tie-break PR number).
- **Check evaluation & checkless repos**: By default (`require_checks: true`), evaluates all CheckRuns and StatusContexts on `headRefOid` via GraphQL `statusCheckRollup.contexts` (using `github.token`), ignoring names matching `ignore_check_prefixes` (default `evidence/`), and refuses direct-merge fallback when zero non-ignored checks are reported so a rebase can never race ahead of CI registration. Set `require_checks: false` for checkless or GitHub Free private repositories (where branch protection and `allow_auto_merge` are unavailable) to skip `--auto` and direct-merge immediately after commit/rebase + `u0` verification.
- **Machine-readable markers**:
  - Eviction comments prepend `<!-- merge-queue:evicted head=<headRefOid> reason=<conflict|patch_changed|checks_failed|checks_cancelled|stale|stale-transaction|fork_pr|review_blocked|update_failed> -->`.
  - In-transaction conflict comments prepend `<!-- merge-queue:conflict head=<headRefOid> -->` (deduplicated per head SHA; keeps `processing_label` + `ready_label` + `preparing_label` held while resolving in place).
  - Transaction lease renewal comments contain `<!-- merge-queue:keepalive -->` (recognized by `watchdog` while `preparing_label` is held to extend `stale_after_minutes`).
- **Zero runtime dependencies**: Runs straight from `.ts` source via Node 22+ native type stripping.

## Caller Workflow Example

Add `.github/workflows/merge-queue.yml` to a repository:

```yaml
name: Merge Queue

on:
  push:
    branches: [main]
  pull_request_target:
    types: [labeled, unlabeled, closed, synchronize]
  workflow_run:
    workflows: [PR Check]
    types: [completed]
  schedule:
    - cron: '*/10 * * * *'
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write
  issues: write
  actions: write
  checks: read
  statuses: read

jobs:
  merge-queue:
    uses: mouriya-devops/merge-queue/.github/workflows/merge-queue.yml@main
    with:
      target_branch: main
      merge_method: squash
    secrets:
      merge_queue_app_id: ${{ secrets.MERGE_QUEUE_APP_ID }}
      merge_queue_app_private_key: ${{ secrets.MERGE_QUEUE_APP_PRIVATE_KEY }}
      # Or use a PAT fallback instead of a GitHub App:
      # merge_queue_token: ${{ secrets.MERGE_QUEUE_TOKEN }}
```

> **Why `pull_request_target`?** GitHub Actions silently skips `on: pull_request` workflows whenever a PR has merge conflicts (`mergeable=CONFLICTING` / unable to construct `refs/pull/<n>/merge`), leaving conflicting PRs stuck in the queue until an unrelated event fires. This reusable workflow is safe under `pull_request_target` because it never checks out or executes untrusted PR code — it only runs `mouriya-devops/merge-queue/actions/merge-queue@main` to call GitHub APIs and perform isolated git rebase operations on same-repository branches (immediately evicting fork PRs). The reusable workflow also accepts `pull_request` events for backward compatibility.
>
> Filter `workflow_run.workflows` to your primary CI workflow(s) (e.g. `[PR Check]`) rather than forwarding every workflow completion; the `schedule` watchdog handles missed or slow events.

## Prerequisites

1. **Repository Auto-Merge & Branch Protection** (when `require_checks: true`, default):
   - Enable `Settings -> General -> Allow auto-merge`.
   - Configure Branch Protection / Ruleset on `target_branch` with `strict: true` (require branches to be up to date) and required status checks (e.g. `test`).
   - For checkless or GitHub Free private repos (where GitHub disables branch protection and `allow_auto_merge`), pass `require_checks: false` in the caller workflow; the queue will rebase, enforce `verify_patch_id`, and direct-merge with `--match-head-commit` without calling `--auto`.
2. **GitHub App (recommended) or PAT**:
   - Grant the App `Contents: Read & write`, `Pull requests: Read & write`, and `Issues: Read & write` on target repositories, and pass `merge_queue_app_id` + `merge_queue_app_private_key` (or `merge_queue_token`).
   - Using default `GITHUB_TOKEN` works in `dry_run: true`, but live pushes and auto-merges performed by `GITHUB_TOKEN` do not trigger downstream GitHub Actions workflows.
3. **Labels**: Create `merge-queue: ready`, `merge-queue: processing`, `merge-queue: preparing`, and `merge-queue: action-required` (or customize via inputs).

## Inputs (`workflow_call`)

| Input | Default | Description |
| --- | --- | --- |
| `target_branch` | `main` | Target branch for queued PRs (required in composite action). |
| `merge_method` | `squash` | `squash`, `merge`, or `rebase` passed to `gh pr merge --auto`. |
| `ready_label` | `merge-queue: ready` | Label placing a PR into the queue. |
| `processing_label` | `merge-queue: processing` | System label marking the single in-flight PR. |
| `preparing_label` | `merge-queue: preparing` | Transaction-open label: hold lock and rebase onto `target_branch` without merging until removed. |
| `requires_action_label` | `merge-queue: action-required` | System label applied on eviction. |
| `block_labels` | `dont merge,do not merge` | Hold labels that pause/skip a PR and disarm auto-merge. |
| `require_review` | `false` | When `true`, skip `REVIEW_REQUIRED` and evict `CHANGES_REQUESTED`. |
| `require_checks` | `true` | Require PR checks & auto-merge; set `false` for checkless / GitHub Free private repos to direct-merge immediately after rebase. |
| `verify_patch_id` | `true` | Evict instead of pushing if rebase alters both `patch-id` and `u0`. |
| `ignore_check_prefixes` | `evidence/` | Check/status name prefixes excluded from check evaluation. |
| `stale_after_minutes` | `90` | Watchdog stale threshold in minutes. |
| `max_check_reruns` | `2` | Max automatic re-runs of cancelled runs per SHA (up to `max + 1` total attempts). |
| `dry_run` | `false` | Log intended mutations without mutating GitHub or pushing git refs. |
| `runs_on` | `ubuntu-24.04` | Runner label for reusable workflow jobs. |

## Development

```bash
npm install
npm run typecheck
npm test
```
