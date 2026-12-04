# Branch protection for `dev` and `main`

`ci-gate` is the required status check of `main`. It waits for `ci-security` and for every path-filtered CI workflow
that the PR touches (`ci-terraform`, `ci-functions`, `ci-frontend`, `ci-firestore-rules`), and fails if any of them
fails. Workflows that are not triggered by the PR's paths are not expected, so they cannot block the merge.

Keep the `filters` in `ci-gate.yml` in sync with the `paths` of each CI workflow.

## Rulesets (state of the repository)

| Ruleset | Branch | Pull request | Required checks | Other rules | Bypass |
| --- | --- | --- | --- | --- | --- |
| `dev protection` | `dev` (default branch) | 1 approval, review threads resolved, squash only | none | signed commits, linear history, no deletion, no force push | organization admins (the `chore: merge main into dev` of a release) |
| `main protection` | `main` | 2 approvals, last push approved by someone else, stale approvals dismissed, review threads resolved, squash only | `only-dev`, `ci-gate` | signed commits, no deletion, no force push, no creation | none |
| `release-tags` | `v*` tags | | | creating, moving and deleting a tag is refused | the release GitHub App, the repository Admin role, the account `Zeishy` ([`release.md`](release.md#tag-ruleset)) |

`check-source-branch` (the `only-dev` check) restricts PRs to `main` to the `dev` branch. The `release` workflow
pushes tags, not commits, to `main`, so it is not affected by these rules.

## Why no check is required on `dev`

`dev` deploys on every merge, but the gate there is the review: the path-filtered workflows run on every PR into
`dev`, so a red CI is in front of the reviewer, who must approve before the squash merge. `dev` is the environment
where a broken change may land and is fixed forward. The CI becomes **required** on the way to prd: `ci-gate` on the
release PR `dev` → `main`, then the reviewer of the `prd` Environment on the tag deploy.

`ci-gate` only runs on PRs to `main`, where it is required: on a PR into `dev` it would hold a runner of the PR scale
set while it waits, for a check nobody requires.
