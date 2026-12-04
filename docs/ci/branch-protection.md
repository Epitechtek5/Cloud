# Branch protection for `dev` and `main`

`ci-gate` is the required status check of **both** branches. It waits for `ci-security` and for every path-filtered
CI workflow that the PR touches (`ci-terraform`, `ci-functions`, `ci-frontend`, `ci-firestore-rules`), and fails if
any of them fails. Workflows that are not triggered by the PR's paths are not expected, so they cannot block the
merge. It is required on `dev` too because `dev` deploys on every merge (`deploy.yml`): a PR with a red CI must not
reach the dev environment either.

Keep the `filters` in `ci-gate.yml` in sync with the `paths` of each CI workflow.

## Rulesets (state of the repository)

| Ruleset | Branch | Pull request | Required checks | Other rules | Bypass |
| --- | --- | --- | --- | --- | --- |
| `dev protection` | `dev` (default branch) | 1 approval, review threads resolved, squash only | `ci-gate` (from the update below; none before) | signed commits, linear history, no deletion, no force push | organization admins (the `chore: merge main into dev` of a release) |
| `main protection` | `main` | 2 approvals, last push approved by someone else, stale approvals dismissed, review threads resolved, squash only | `only-dev`, `ci-gate` | signed commits, no deletion, no force push, no creation | none |
| `release-tags` | `v*` tags | | | creating, moving and deleting a tag is refused | the release GitHub App, repository admins and one user |

`check-source-branch` (the `only-dev` check) restricts PRs to `main` to the `dev` branch. The `release` workflow
pushes tags, not commits, to `main`, so it is not affected by these rules.

## Requiring `ci-gate` on `dev` (admin required)

Apply it **after** the change of `ci-gate.yml` that runs it on PRs to `dev` is merged: before that, no PR into `dev`
reports the check, so they would all wait for it. An open PR reports `ci-gate` from its next push; until then, push
to it or use *Update branch*.

The update keeps every other rule of the ruleset and only fills its empty list of required checks (`PUT` replaces the
whole ruleset, so the payload repeats them; review it before running it):

```bash
gh api repos/Epitechtek5/Cloud/rulesets/25630825 -X PUT --input - <<'JSON'
{
  "name": "dev protection",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [ { "actor_id": null, "actor_type": "OrganizationAdmin", "bypass_mode": "always" } ],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    { "type": "required_signatures" },
    { "type": "pull_request", "parameters": { "allowed_merge_methods": ["squash"], "dismiss_stale_reviews_on_push": false, "require_code_owner_review": false, "require_last_push_approval": false, "required_approving_review_count": 1, "required_review_thread_resolution": true } },
    { "type": "required_status_checks", "parameters": { "do_not_enforce_on_create": false, "strict_required_status_checks_policy": false, "required_status_checks": [ { "context": "ci-gate", "integration_id": 15368 } ] } }
  ]
}
JSON
```

`integration_id` 15368 is GitHub Actions: only a check reported by a workflow satisfies the rule, as on `main`.
Check the result with `gh api repos/Epitechtek5/Cloud/rulesets/25630825 --jq '.rules[] | select(.type == "required_status_checks")'`.
