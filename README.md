# merge-queue

Rebase-based GitHub Actions merge queue that lets independent PRs be verified and landed side by side, makes conflicting PRs wait for each other, and guards every rebase with `patch-id` / zero-context (`u0`) conservation. Adapted from [howdycom/merge-queue](https://github.com/howdycom/merge-queue) (MIT).

## Design

- **Admission by conflict**: a PR may be verified, and may land, unless a conflicting PR has to land first.
  - **Conflict** means that either branch's patch, laid on top of the other one, conflicts or changes its patch (`patch-id` and `u0` both differ). Branches are compared with `git merge-tree`, so nothing is checked out or pushed. Every queue event compares again, so a new commit on any taking-part branch is taken into account.
  - **Order**: of two conflicting PRs, the later one waits. A coordinated PR brings its own number (see queue entries below); any other PR is numbered by its latest `ready_label` time.
  - **Stepping aside**: a PR that its coordinator marks `away`, that carries a block label, is a draft, or shows no activity for `stale_after_minutes` keeps its number but holds nobody back.
- **Bug PRs (`priority_label`, default `bug`)**: they land first, and every conflicting PR waits for one from the moment it is open until it lands or closes, even while it is not ready. Bug PRs wait only for earlier conflicting bug PRs. A bug PR must not depend on a queued PR: the two would wait for each other. A PR labelled `ghc` is a bug PR only when its queue entry says so.
  - **After landing**: while the queue entry of a landed bug PR exists, its coordinator is still correcting the issues the fix affects, and conflicting coordinated PRs keep waiting. Branches that already contain the fix do not wait. The coordinator removes the entry when it is done; an entry without activity for `stale_after_minutes` holds nobody back.
- **Queue entries** (`refs/tally/queue/<owner>/<repo>/<root issue>`): written by the coordinator of a PR that needs verification, only read by the queue. The commit message carries `{ pr, enteredAt, phase, bug }`; `phase` is `verifying`, `committed` or `away`, and rewriting the entry renews its activity. The entry decides whether the PR may land. Its labels only start the workflow and show the state to people: `preparing_label` while verifying, removed on commit.
- **Admissions** (`refs/merge-queue/admission/<target_branch>`): written only by the queue. The commit message carries, for each PR, the compared `head`, `state` (`admitted` or `waiting`), `waitingFor`, `express`, and `base` (`clean` or `conflict` against `target_branch`).
- **Rebase when a turn starts**: a coordinated PR is rebased once, when it becomes admitted. While it is being verified the queue leaves its branch alone, and it is rebased again when it lands.
- **One landing at a time**: `processing_label` marks the PR that is landing. If that PR is no longer committed, or a conflicting bug PR opens, auto-merge is disarmed and the slot is released.
- **True `git rebase` + `git push --force-with-lease`**: Replaces GitHub's merge-commit `update-branch` endpoint. Before rebasing, disarms auto-merge so GitHub can never merge an outdated head.
- **`patch-id` / `u0` conservation guard**: Computes canonical `patch-id` and zero-context (`u0`) `patch-id` before and after rebase (matching `tally`'s `gh-contract` algorithm). With `verify_patch_id: true` (default), a landing PR whose `patch-id` and `u0` both diverge is not pushed and is evicted (`reason=patch_changed`).
- **State lives in GitHub**: besides the two kinds of refs above, everything is read from the PRs:
  - Landing PR: open PR targeting `target_branch` carrying `processing_label` (strongly-consistent REST issues query).
  - Watched SHA: live `headRefOid`.
  - Stale clock of the landing PR: `max(latest processing_label timeline event, head commit committedDate)`.
  - Cancelled-check rerun budget: authoritative `run_attempt` from `repos/{repo}/actions/runs?head_sha=<sha>`.
- **Check evaluation & checkless repos**: By default (`require_checks: true`), evaluates all CheckRuns and StatusContexts on `headRefOid` via GraphQL `statusCheckRollup.contexts` (using `github.token`), ignoring names matching `ignore_check_prefixes` (default `evidence/`), and refuses direct-merge fallback when zero non-ignored checks are reported so a rebase can never race ahead of CI registration. Set `require_checks: false` for checkless or GitHub Free private repositories (where branch protection and `allow_auto_merge` are unavailable) to skip `--auto` and direct-merge immediately after commit/rebase + `u0` verification.
- **Machine-readable markers**:
  - Eviction comments prepend `<!-- merge-queue:evicted head=<headRefOid> reason=<conflict|patch_changed|checks_failed|checks_cancelled|stale|fork_pr|review_blocked|update_failed> -->`.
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
| `processing_label` | `merge-queue: processing` | System label marking the PR that is landing. |
| `preparing_label` | `merge-queue: preparing` | The PR is still being verified: it takes part in the queue but does not land until the label is removed. |
| `priority_label` | `bug` | Marks bug PRs, which land first and hold back conflicting PRs; set `''` to disable. |
| `requires_action_label` | `merge-queue: action-required` | System label applied on eviction. |
| `block_labels` | `dont merge,do not merge` | Hold labels that pause/skip a PR and disarm auto-merge. |
| `require_review` | `false` | When `true`, skip `REVIEW_REQUIRED` and evict `CHANGES_REQUESTED`. |
| `require_checks` | `true` | Require PR checks & auto-merge; set `false` for checkless / GitHub Free private repos to direct-merge immediately after rebase. |
| `verify_patch_id` | `true` | Refuse to push and evict if the landing rebase alters both `patch-id` and `u0`. |
| `ignore_check_prefixes` | `evidence/` | Check/status name prefixes excluded from check evaluation. |
| `stale_after_minutes` | `90` | Minutes without activity after which a landing PR is requeued or evicted, and a PR being verified stops holding others back. |
| `max_check_reruns` | `2` | Max automatic re-runs of cancelled runs per SHA (up to `max + 1` total attempts). |
| `dry_run` | `false` | Log intended mutations without mutating GitHub or pushing git refs. |
| `runs_on` | `ubuntu-24.04` | Runner label for reusable workflow jobs. |

## Development

```bash
npm install
npm run typecheck
npm test
```

`spec/admission.qnt` models the waiting rules; its header lists the checks to run after changing them.
