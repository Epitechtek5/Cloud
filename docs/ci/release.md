# Release

`release.yml` runs `semantic-release` on every push to `main`. A `feat:` commit creates a minor version, a `fix:`
(or `perf:`) a patch, and `!` or a `BREAKING CHANGE:` footer a major one. It creates the `vX.Y.Z` tag and the
GitHub Release. The tag then triggers `deploy.yml`. There is no `git` plugin, so nothing is committed back to `main`.

## Deployments

`deploy.yml` builds the app once per run and deploys it to a single environment:

| Trigger | Environment | Code deployed |
| --- | --- | --- |
| push to `dev` (merged PR) | `dev` | the `dev` branch |
| `vX.Y.Z` tag (release from `main`) | `prd`, after approval by a required reviewer | the tagged `main` commit |

A tag does not redeploy `dev`: it would roll it back to `main`, which is behind `dev`. Pushes to `dev` that only
change `docs/**` or Markdown files do not trigger a deployment. Each environment has its own `concurrency` group in
`deploy-env.yml`, so two Terraform applies never run at the same time on the same state.

The `dev` and `prd` GitHub Environments must allow these refs in their deployment branch rules: the `dev` branch
for `dev`, `v*` tags for `prd`.

`pr-title.yml` checks PR titles against Conventional Commits, because a squash merge turns the title into the
commit message that semantic-release reads.

## Release GitHub App

A tag pushed with the default `GITHUB_TOKEN` does not trigger other workflows, so the release runs as a GitHub App.

1. Create the app (organization settings, Developer settings, GitHub Apps), no webhook.
2. Minimal repository permissions: **Contents: read and write** (push the tag, create the release),
   **Issues: read and write** and **Pull requests: read and write** (semantic-release comments on released
   issues and PRs), Metadata: read. Nothing else.
3. Install it on `Epitechtek5/Cloud` only.
4. Add the repository secrets `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY`.

The private key is the one long-lived credential of this setup, and it only grants the permissions above on this
repository, never cloud access. Cloud access stays keyless (OIDC).

## Tag ruleset

The `release-tags` ruleset on `refs/tags/v*` has the rules **Restrict creations**, **Restrict updates** and
**Restrict deletions**. Its bypass actors (mode *always*) are:

- the release GitHub App (`epitechtek5-cloud-release`), which creates the tags;
- the repository role **Admin**, which the three team members hold;
- the account `Zeishy` by name, redundant with the Admin role.

Anyone else can neither create, move nor delete a `v*` tag. A bypass actor can do all three: the admins could
push or move a tag by hand, which would deploy prd. In practice every release (`v1.0.1`, `v1.1.0`, `v1.2.0`) was
created by the app, and a tag deploy still waits for a reviewer of the `prd` Environment. To restrict tags to the
app alone, as first designed, remove the Admin role and the named account from the bypass list.

## Dry run

Run the `release` workflow manually (Actions, `release`, Run workflow) on a test branch with `dry_run` enabled.
It prints the next version and the release notes without creating anything. Locally:
`npx semantic-release --dry-run --no-ci --branches <branch>`.

## Tag signing (decision: tags are not signed)

Decision: **tags are not signed with a GPG key in CI.** The parent issue accepts either a GPG key or a written
justification, and this is the justification.

- A signing key stored in GitHub is a second long-lived secret, which goes against the keyless goal.
- `semantic-release` creates lightweight tags, which cannot be "Verified". Signing would require annotated tags
  (`tag.gpgSign`), a key imported at every run, and rotation.
- A GitHub App has no GPG key setting, and the "Verified" badge needs a key attached to a user account. It would
  need a dedicated machine user that becomes the author of the tags instead of the app.
- Keyless signing (Sigstore `gitsign`) fits the goal, but GitHub does not show "Verified" for it.

Integrity comes from the tag ruleset (only the release app and the repository admins can create, move or delete
`v*` tags), from the reviewer of the `prd` Environment before any tag deploys, and from every release being produced
by a workflow run that can be audited.

Revisit this if the subject or a reviewer explicitly requires "Verified" tags: use a dedicated machine user, a
GPG key stored as a secret, and `tag.gpgSign`, and update the ruleset bypass actor accordingly.
