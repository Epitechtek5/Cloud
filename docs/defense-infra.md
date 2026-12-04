# Defense runbook: infra part

Part of the defense runbook (#79, subject 5.3), next to [`defense-functions.md`](defense-functions.md) (cloud
functions, #84) and [`defense-front.md`](defense-front.md) (front, #85). It covers what the infra track must show: the
pipeline from a PR to **prd**, the self-hosted runners up and used, runner **node** scaling, the security of the
foundation and of the pipeline (keyless CI, private cluster, least privilege, secrets), and the monitoring and alerts of
the cluster. Anyone in the team must be able to run it, not only the person who built it, so every step gives the
command, what to expect and what to do if it goes wrong.

Same conventions as the other two parts, plus the cluster:

```bash
export PRD=huiledecloud-cloudnative-prd
export DEV=sage-inquiry-512409-h3            # display name huiledecloud-cloudnative-dev
export REPO=Epitechtek5/Cloud
export CLUSTER=huiledecloud-prd-runners ZONE=europe-west9-b
# kubectl through the DNS-based endpoint (IAM, no allowed IP). Needs kubectl and gke-gcloud-auth-plugin.
gcloud container clusters get-credentials $CLUSTER --zone $ZONE --project $PRD --dns-endpoint
terraform -chdir=infra/foundation init -reconfigure -backend-config=backends/prd.hcl >/dev/null
export CDASH=$(terraform -chdir=infra/foundation output -raw cluster_dashboard_url)
```

The *Expected* columns were checked against prd on 2026-12-04 (read-only commands), unless marked `TODO(prd)`: that
marker means it has not been seen yet. See it during the rehearsal, fix the line if needed, and remove the marker.

## Prerequisites (state on 2026-12-04)

| Needed for | Prerequisite | State |
| --- | --- | --- |
| Everything | last release deployed on prd | `v1.2.0`, deploy run 47102956284 green (2026-12-03) |
| §2, §3 | runners cluster up in prd, both listeners running, GitHub App secret synced | done: controller + 2 listeners `Running`, ExternalSecret `SecretSynced` |
| §2 | `CI_RUNNER` and `CI_RUNNER_TRUSTED` point to the scale sets | done on 2026-12-03 22:34; the PR jobs since then ran on `huiledecloud-prd-runners-runner-*`. The first **trusted** job since the switch, `wif-isolation` on 2026-12-04 ([run 47344144563](https://github.com/Epitechtek5/Cloud/actions/runs/47344144563)), ran on `huiledecloud-prd-runners-trusted-runner-b7fwn` (`v1.2.0` was released and deployed on GitHub-hosted runners: the release jobs move with the next release) |
| §2 (public repository) | fork PRs need an approval before they run on our nodes | done: `all_external_contributors` |
| §3 | the `runners-load` workflow has run once and its numbers are in [`load-testing.md`](load-testing.md#foundation) | `TODO(prd)`: never run, the results table is empty |
| §4 | a green `wif-isolation` run to show | done: [run 47344144563](https://github.com/Epitechtek5/Cloud/actions/runs/47344144563), 2026-12-04 13:28, from `dev` on the trusted pool: dev → dev accepted, both dev → prd attempts refused |
| §5 | alert policies on prd, Discord webhook secret | done: 8 policies enabled (3 of them for the runners), `discord-alerts-webhook` has a version |

## Before the defense (D-1, then again 1 h before)

| Check | Command / place | Expected |
| --- | --- | --- |
| Last release deployed on prd | Actions → `deploy` run of the last tag | green, `deploy-prd` job included |
| Nothing drifts | the `ci-terraform` comment of the last infra PR, or a local `terraform plan` of `infra/foundation` with `-var-file=prd.tfvars` | `No changes` for `foundation` and `serverless`, dev and prd |
| Cluster running, private | `gcloud container clusters describe $CLUSTER --zone $ZONE --project $PRD --format='yaml(status,privateClusterConfig.enablePrivateNodes,masterAuthorizedNetworksConfig,workloadIdentityConfig)'` | `RUNNING`, `enablePrivateNodes: true`, authorized networks `enabled: true` with no CIDR, `workloadPool: huiledecloud-cloudnative-prd.svc.id.goog` |
| Controller and listeners | `kubectl -n arc-systems get pods` | `arc-gha-rs-controller-…`, `huiledecloud-prd-runners-…-listener`, `huiledecloud-prd-runners-trusted-…-listener`, all `Running` |
| GitHub App secret synced | `kubectl -n arc-runners get externalsecret arc-github-app` | `SecretSynced`, `READY True` |
| Workflows use our runners | `gh variable list --repo $REPO \| grep CI_RUNNER` | `huiledecloud-prd-runners` and `huiledecloud-prd-runners-trusted` (not `ubuntu-latest`) |
| No runner stuck | `kubectl -n arc-runners get pods` | no pod, or only pods of jobs running now |
| Idle node count | `kubectl get nodes -L cloud.google.com/gke-nodepool` | **1** node of pool `runners`, none of `runners-trusted` (otherwise a job is running, or the scale-down is not done yet: wait 10 min) |
| No user-managed key | the loop of [`infra/access/README.md`](../infra/access/README.md#checks) "No key" | every list `Listed 0 items.` |
| Alerts reach Discord | `scripts/test-alert-discord.sh $PRD`, then `--resolved` | a test incident, then its closing message, in the alert channel |
| No load test or release running | Actions page | nothing queued: the team's PR jobs share the scale set with `runners-load` |
| Accounts | each presenter is a repository admin (to show *Settings → Actions → Runners*) and Owner or Editor on both projects | pages open without "permission denied" |

Keep open in browser tabs: the GitHub *Actions* page, a merged PR with its checks and the `ci-terraform` plan comment,
*Settings → Actions → Runners*, the cluster dashboard (`$CDASH`), Logs Explorer on `$PRD`, the IAM page of `$PRD`, the
Discord alert channel. A terminal with `kubectl` already authenticated (the `get-credentials` line above).

## 1. From the IDE to production, infra side (≈ 3 min)

The front runbook ([`defense-front.md`](defense-front.md) §3) shows the same flow from a front PR. Show one of the two
live, not both; this one is the natural choice when the jury asks about Terraform.

| Step | Show | What the jury sees | Explain |
| --- | --- | --- | --- |
| 1 | A branch, an edit in `infra/`, a commit: `git log --format='%h %G? %an %s' -3` | `G` on your commits | every member signs (GPG); what lands on `dev` and `main` is a squash signed by GitHub (master runbook, *Signed commits*) |
| 2 | The PR into `dev`, its checks | `ci-terraform`, `ci-security`, `pr-title`: the workflows its paths trigger | no check is required on `dev`: the gate before the dev deploy is the review (1 approval, threads resolved, squash signed by GitHub). The CI is required at the release: `ci-gate` waits for the same path-filtered workflows on the PR `dev` → `main` (step 5) ([`ci/branch-protection.md`](ci/branch-protection.md)) |
| 3 | The plan comment of `ci-terraform` on the PR | one plan per stack (`foundation`, `serverless`) and per environment (dev **and** prd) | the plan runs as `gha-plan` (read only), so a PR can never change anything; a change that breaks prd is seen in the PR, not after the release. Before it: `fmt`, `validate`, `terraform test`, tflint, checkov |
| 4 | Review, squash merge → Actions → `deploy` on `dev` | jobs `build` then `deploy-dev / deploy-dev` | `build` makes the functions zip and the front **once**; `deploy-env` applies `foundation` then `serverless` with that artifact, registers the slash commands, runs the smoke tests |
| 5 | The release PR `dev` → `main`, then Actions → `release` | the two required checks: `ci-gate` (every workflow the release touches is green) and `check-source-branch` (only `dev` may go into `main`); semantic-release creates `vX.Y.Z` and the GitHub release | version from the Conventional Commit titles; the tag is pushed by the release GitHub App; the `release-tags` ruleset refuses to create, move or delete a `v*` tag to anyone but the app and the repository admins ([`ci/release.md`](ci/release.md#tag-ruleset)) |
| 6 | Actions → `deploy` on the tag | `deploy-prd` *Waiting for review*, then green after an approval | the `prd` Environment accepts `v*` tags only and needs a reviewer among the three of us, self-review prevented; the WIF provider of prd refuses any job not in that Environment (§4) |
| 7 | The job log of `build`: *Set up job* → *Runner name* | `huiledecloud-prd-runners-trusted-…` (`TODO(prd)`: true from the first release after the switch of 2026-12-03) | credentials-holding jobs run on the trusted scale set; `deploy-env` itself runs on `ubuntu-latest` on purpose, because it can replace the cluster it would run on (§2) |

Do not trigger a real release during the defense unless the team agreed: show the last one (`v1.2.0`: release run
47102890557, deploy run 47102956284).

## 2. Self-hosted runners up and used (≈ 3 min)

Start the load of §3 **now** (`gh workflow run runners-load.yml --repo $REPO -f jobs=6 -f minutes=8`): its jobs are the
live proof of this section, and the nodes need a few minutes to come up.

| Step | Show | What the jury sees | Explain |
| --- | --- | --- | --- |
| 1 | *Settings → Actions → Runners* | the two scale sets `huiledecloud-prd-runners` and `huiledecloud-prd-runners-trusted`, with the runners currently online | ARC (Actions Runner Controller), runner scale sets, installed by Terraform with Helm (`infra/foundation/runners.tf`, chart 0.15.1 pinned) |
| 2 | `kubectl -n arc-systems get pods` | the controller and one listener per scale set | the listener long-polls GitHub over HTTPS (outbound only); the controller creates one pod per job |
| 3 | `kubectl -n arc-runners get pods -w` while the `runners-load` jobs start | `huiledecloud-prd-runners-…-runner-xxxxx` pods appear (`Pending`, then `Running`), and disappear when their job ends | **ephemeral**: one pod per job, deleted afterwards, nothing shared between jobs; `minRunners = 0`, `maxRunners = 4` (PR) and 2 (trusted) |
| 4 | A job of the run: *Set up job* → *Runner name*, or `gh api repos/$REPO/actions/runs/<run id>/jobs --jq '.jobs[] \| [.name, .runner_name] \| @tsv'` | `huiledecloud-prd-runners-runner-…`, the name of a pod of step 3 | every job of every workflow selects `vars.CI_RUNNER` (PR jobs) or `vars.CI_RUNNER_TRUSTED` (jobs holding credentials); no fallback: an unset variable fails the run instead of running elsewhere |
| 5 | `gh variable list --repo $REPO \| grep CI_RUNNER` | the two scale set names | `scripts/switch-runners.sh github-hosted\|self-hosted` switches everything without a commit (used while the cluster is down) |
| 6 | `gcloud container node-pools list --cluster $CLUSTER --zone $ZONE --project $PRD --format='table(name,config.machineType,config.spot,config.diskSizeGb,autoscaling.minNodeCount,autoscaling.maxNodeCount,config.workloadMetadataConfig.mode)'` | `runners`: `e2-standard-4`, Spot, 50 GB, 1 → 3, `GKE_METADATA`; `runners-trusted`: same, 0 → 1 (min shown empty) | two pools so that a PR job never shares a node with a deploy token: the trusted pods select `runners-trusted` and are the only ones tolerating its taint `ci-runners=trusted:NoSchedule` |

Why the cluster is in **prd**, and why `deploy-env` and `destroy` run on GitHub-hosted runners: dev is destroyed and
re-created for the reproducibility checks, so the CI must not live there (#55); and a job cannot destroy or replace the
cluster it runs on (the pod would die in the middle of `terraform destroy`, leaving the state locked)
([`ci/self-hosted-runners.md`](ci/self-hosted-runners.md#bootstrap-exception-the-jobs-that-create-or-destroy-the-cluster)).

## 3. Runner node scaling (≈ 3 min, then a look 10 min later)

The `runners-load` run started in §2: 6 jobs, each holding a PR runner and one busy core for 8 minutes, no repository
code, no credential. Procedure and curves: [`observability.md`](observability.md#demo-n-parallel-jobs).

On `$CDASH` ("CI runners · cluster and node autoscaling (huiledecloud-prd-runners)"), time range 1 hour, auto-refresh on:

1. **Runners** row: 6 jobs, 4 runner pods desired (`maxRunners`), most of them `Pending`: they do not fit on the one
   idle node. The 2 extra jobs wait for a free runner.
2. **Nodes and autoscaler** row, within 1 to 3 minutes: scale-up decisions, the `runners` node count rising towards 3,
   **never above its threshold line** (the cost ceiling). In the terminal: `kubectl get nodes -L cloud.google.com/gke-nodepool -w`.
3. **Nodes** and **Pods, cluster** rows: a new line per node, its CPU rising; CPU *requested* by `arc-runners` reaching
   allocatable is what triggered the scale-up.
4. **Logs** panel: `increasedMigs` with `requestedNodes` (scale-up), later `nodesToBeRemoved`.
5. After the jobs (about 8 minutes) the runner pods go back to 0; about **10 minutes** later (default scale-down delay
   of the GKE autoscaler) scale-down decisions bring the node count back to 1. Come back to the dashboard at the end of
   the infra part, or during the questions.

Explain: the cluster autoscaler reacts to **pending pods** and their requests (runner + `dind` = 1.5 CPU, 3 GiB, so an
`e2-standard-4` holds 2), not to CPU usage. Pod scaling is ARC (one pod per queued job), node scaling is the GKE
autoscaler (1 → 3 nodes, 0 → 1 for the trusted pool); Spot nodes and both ceilings bound the bill.

Serverless and queue scaling (the other half of subject point 4) is in [`defense-functions.md`](defense-functions.md) §2.

Write the numbers of the run in [`load-testing.md`](load-testing.md#foundation) (peak pods, peak nodes, dispatch to
first new node, end of jobs to minimum nodes).

## 4. Security of the foundation and the pipeline (≈ 4 min)

| Point | Show | Expected | Explain |
| --- | --- | --- | --- |
| No key, anywhere | `for sa in gha-deploy gha-plan; do gcloud iam service-accounts keys list --iam-account $sa@$PRD.iam.gserviceaccount.com --managed-by user --project $PRD; done` | `Listed 0 items.` twice | neither account has `iam.serviceAccountKeys.create`; the GitHub variables only hold identifiers (`scripts/publish-github-variables.sh`) |
| WIF, scoped to this repository and environment | `gcloud iam workload-identity-pools providers list --workload-identity-pool github --location global --project $PRD --format='value(attributeCondition)'` | `assertion.repository == 'Epitechtek5/Cloud' && assertion.repository_owner_id == '345497600' && assertion.repository_id == '1429506566' && (!assertion.sub.contains(':environment:') \|\| assertion.sub.endsWith(':environment:prd'))` | the GitHub OIDC token is exchanged with STS for a **1 h** token; the repository is pinned by name **and** immutable ids (a re-created repository with the same name is refused); a job of another Environment is refused ([`infra/access/README.md`](../infra/access/README.md#how-a-job-authenticates)) |
| Isolation proved | Actions → `wif-isolation` → the last green run ([run 47344144563](https://github.com/Epitechtek5/Cloud/actions/runs/47344144563), 2026-12-04; it is read-only, run it again if you want a fresh one) | step "dev → dev deploy account" green, "dev → prd deploy" and "dev → prd plan" failed, "Check the refusals" green | a `dev` job cannot get any prd identity, even with the workflow under its control |
| Two pipeline identities | IAM page of `$PRD`, filter `gha-` | `gha-plan`: Viewer, Security Reviewer, Firebase Rules Viewer; `gha-deploy`: one role per resource family, no Editor or Owner | `gha-plan` runs the PR plans of untrusted code, read only (it can only lock, never write a state); `gha-deploy` only in the `dev` / `prd` Environment ([`infra-security.md`](infra-security.md#identities)) |
| The pipeline cannot grant itself more | `infra/access/roles.tf`, the `projectIamAdmin` binding and its condition | an IAM condition listing the grantable roles; never `owner`, `editor` or an admin role | `infra/access` (WIF, accounts, roles, people) is applied by a project Owner, never by the pipeline, never destroyed by `destroy.yml` |
| Private cluster | the `clusters describe` line of the checklist, then `kubectl get nodes -o wide` | `enablePrivateNodes: true`; authorized networks enabled with no CIDR; `EXTERNAL-IP` `<none>` | nodes without public IP, outbound through Cloud NAT only; the control plane is reached through its **DNS-based endpoint**, where every request is checked by IAM: the GitHub-hosted deploy jobs get in without an allowed IP |
| No ingress | `gcloud compute firewall-rules list --project $PRD --filter='network~huiledecloud-prd-vpc' --format='table(name,direction,priority,sourceRanges.list())'`, then `kubectl -n arc-runners get networkpolicy` | `huiledecloud-prd-vpc-deny-all-ingress`, `INGRESS`, 65534, `0.0.0.0/0`, plus the two rules GKE adds for traffic inside the cluster (sources `10.1.2.0/24`, the runners subnet, and `10.1.32.0/20`, its pod range): nothing from outside the VPC; `runners-deny-ingress` and `runners-egress-internet-only` | runner pods accept no connection and can only reach the Internet, not the private ranges (Dataplane V2 enforces the policies) |
| Pods cannot use the node identity | the `node-pools list` of §2 | `GKE_METADATA` on both pools | Workload Identity on the nodes: a pod sees only its own Kubernetes identity; the node SA has `container.defaultNodeServiceAccount` only |
| Runner pods cannot read the secrets | `kubectl auth can-i get secrets -n arc-runners --as=system:serviceaccount:arc-runners:huiledecloud-prd-runners-gha-rs-no-permission` | `no` | the runner service account of the chart has no permission at all |
| GitHub App key of the runners | `gcloud secrets get-iam-policy arc-github-app-private-key --project $PRD`, then `kubectl -n arc-runners get externalsecret arc-github-app` | only `arc-secrets@…` reads it; `SecretSynced` | Secret Manager → External Secrets Operator, through Workload Identity (no SA key), scoped to `arc-runners`; no value in Git, tfvars or a state ([`ci/self-hosted-runners.md`](ci/self-hosted-runners.md#github-app-secret-secret-manager)) |
| State bucket private | `gcloud storage buckets describe gs://huiledecloud-prd-tfstate --format='yaml(public_access_prevention,uniform_bucket_level_access,versioning_enabled)'` | `enforced`, `true`, `true` | the states hold resource names and ids; only `gha-deploy` writes them, versioning keeps the history |
| Secrets never in the repository | the `gitleaks` job of `ci-security` on a PR | green; it blocks a PR that adds a secret | full history scanned on `main`; a leaked secret is rotated first ([`ci/security.md`](ci/security.md)) |
| Fork PRs gated | *Settings → Actions → General* → fork pull request workflows | *Require approval for all external contributors* | the repository is public: a fork PR would run code on our nodes next to a privileged `dind` sidecar, so it waits for an approval |

Do not show on a shared screen: the content of a secret version, a `gcloud auth print-access-token`, the Discord
webhook URL.

## 5. Monitoring of the cluster, one alert (≈ 2 min)

1. `$CDASH` again: the scale-up of §3 is the monitoring part of the cluster. Explain the choice: Cloud Monitoring plus
   Google Managed Service for Prometheus scraping the ARC metrics, instead of Prometheus and Grafana on runner nodes
   that have no ingress and can be preempted ([`observability.md`](observability.md#choice-cloud-monitoring-and-google-managed-service-for-prometheus)).
2. Logs Explorer on `$PRD`, a job taken and finished by our runners:
   `resource.type="k8s_container" resource.labels.namespace_name="arc-runners" resource.labels.container_name="runner" textPayload=~"Running job|completed with result"`.
   The lines stay after the pod is gone. Autoscaler decisions:
   `logName="projects/huiledecloud-cloudnative-prd/logs/container.googleapis.com%2Fcluster-autoscaler-visibility"`.
3. `gcloud monitoring policies list --project $PRD --format='table(displayName,enabled)'`: 8 policies, among them
   `[prd] CI runners: node saturation`, `[prd] CI runners: cluster at max nodes` and
   `[prd] CI runners: jobs pending, no node can be added`.
4. The alert of the defense is the DLQ one of the functions runbook (§4, `scripts/demo-dlq-failure.sh`): it fires in
   Discord in about 2 minutes. If the jury wants an alert on the cluster: `[prd] CI runners: cluster at max nodes`
   fires after 10 minutes at the ceiling, which needs more jobs than the nodes hold
   (`gh workflow run runners-load.yml --repo $REPO -f jobs=8 -f minutes=15`); too long to wait for during the slot,
   show its definition and runbook (*Monitoring → Alerting*) instead.

## 6. Infrastructure as code, reproducible (≈ 1 min, on request)

Never destroy anything during the defense. Show the record instead:

- [`reproducibility.md`](reproducibility.md#results): two destroy → apply cycles of dev on 2026-11-27, with the run links,
  about 120 resources destroyed and re-created each time, and `scripts/check-leftovers.sh` reporting nothing billable left but the state bucket and
  the access stack.
- `gcloud container clusters list --project $DEV` prints nothing: dev has no cluster, so a destroy of dev never takes
  the CI down.
- What survives a destroy and why (state bucket, `infra/access`, `infra/billing`, frontend IP, secret containers):
  the table of [`reproducibility.md`](reproducibility.md#what-a-destroy-removes-what-it-keeps).
- Budgets: `infra/billing`, 50 per month on prd, gross cost (credits excluded), alerts at 50, 90, 100 % and 100 %
  forecasted ([`infra/billing/README.md`](../infra/billing/README.md)).

## Questions to expect

| Question | Short answer | Doc |
| --- | --- | --- |
| How does a job get GCP credentials with no key? | GitHub OIDC token (`id-token: write`) → STS exchange against the provider of the project, whose condition pins the repository ids and the Environment → impersonation of `gha-deploy` / `gha-plan` for 1 h | `infra/access/README.md` |
| What stops a PR from deploying to prd? | The plan account is read only; `gha-deploy` of prd needs a job of the `prd` Environment, which accepts only `v*` tags and a reviewer; only the release app and the repository admins can create a tag, and only `dev` can be merged into `main` | `infra-security.md`, `ci/release.md` |
| Why is no check required on PRs into `dev`, when `dev` deploys on every merge? | The review is the gate (1 approval, threads resolved), and the path-filtered workflows still run on every PR, so a red CI is in front of the reviewer; dev is the environment where a broken change may land, and is fixed forward. The CI is **required** on the way to prd: `ci-gate` on the release PR, then the `prd` Environment reviewer on the tag | `ci/branch-protection.md` |
| Can the pipeline give itself Owner? | No: `projectIamAdmin` is conditioned to an allow-list, and the access stack is applied by hand by an Owner | `infra/access/roles.tf` |
| How does node autoscaling work? | ARC creates one pod per queued job; pods that do not fit stay `Pending`; the cluster autoscaler adds a node when pending requests fit a new one, removes a node underused for about 10 minutes | `observability.md` #72 |
| Why one pod per job? | No state, credential or cache left from one job to the next; a compromised job dies with its pod | `ci/self-hosted-runners.md` |
| Why Spot nodes? What if one is preempted? | A fraction of the on-demand price; a preempted job fails and is re-run, queued jobs wait for a new node. `runners_spot = false` if it hurts | `ci/self-hosted-runners.md` § Operate |
| Why a zonal cluster? | A regional one runs the pool in 3 zones (min and max are per zone) and pays the management fee; one zonal cluster per billing account is in the GKE free tier | `infra.md` |
| Why is the cluster in prd? | dev is destroyed and re-created for the reproducibility checks; the CI of both environments must survive it (#55) | `infra.md` |
| Why do `deploy-env` and `destroy` run on GitHub-hosted runners? | They create and destroy the runners' own cluster: on it, the job would kill itself mid-apply and leave the state locked | `ci/self-hosted-runners.md` |
| What if a PR job escapes its container? | Privileged `dind` is the accepted trade-off; the node has no deploy token (trusted jobs are on another, tainted pool), pods cannot use the node identity, egress is Internet-only, fork PRs need approval | `infra-security.md` § Known trade-offs |
| Why `ghaDeployK8sRbac` and not `container.admin`? | The Helm charts create Roles and bindings, which `container.developer` cannot; `container.admin` also allows impersonation and token creation. The custom role has only the 16 RBAC permissions | `ci/self-hosted-runners.md` |
| Where is the runners' GitHub App key? | Secret Manager, read only by `arc-secrets`, synced by External Secrets through Workload Identity into the `arc-runners` namespace | `ci/self-hosted-runners.md` |
| Why Cloud Monitoring and not Prometheus + Grafana? | Nothing extra on small Spot nodes, metrics survive the cluster, IAM access without an ingress, same console as the app | `observability.md` #72 |
| Why are tags not GPG-signed? | A signing key in CI would be a second long-lived secret; integrity comes from the tag ruleset (only the release app and the repository admins can create, move or delete a `v*` tag; every release so far was created by the app) and from the `prd` reviewer before a tag deploys | `ci/release.md` |
| How do you know a destroy leaves nothing? | `destroy.yml` ends with `scripts/check-leftovers.sh`, which fails on anything billable not kept on purpose; two cycles recorded | `reproducibility.md` |
| Why are `access` and `billing` not in the pipeline? | They hold the identities the pipeline uses and the people who can fix it: a broken pipeline or a destroy never locks anyone out | `infra.md` |
| Why 50 GB disks? | Each node disk counts in the regional `SSD_TOTAL_GB` quota (300 GB): with 100 GB disks the trusted node failed with `QUOTA_EXCEEDED` | `infra.md` § Foundation |

## If something breaks during the demo

| Symptom | First check | Fallback |
| --- | --- | --- |
| Jobs stay *Waiting for a runner* | `kubectl -n arc-systems get pods` (listeners), `kubectl -n arc-runners get externalsecret arc-github-app`, `kubectl -n arc-runners get pods` (`Pending`?), `gh variable list` | show a finished run that ran on our runners; for the rest of the defense, `scripts/switch-runners.sh github-hosted` (then `self-hosted` afterwards) |
| Runner pods `Pending`, no new node | autoscaler logs with `jsonPayload.noDecisionStatus.noScaleUp:*` (pool at its ceiling, or `QUOTA_EXCEEDED`); `kubectl describe pod` | it is the ceiling working if the pool is at 3; otherwise show the scale-up of an earlier run on the dashboard (1-hour range back to the rehearsal) |
| The `gha_*` charts are empty | `kubectl -n arc-systems describe podmonitoring arc` | `kubectl -n arc-systems delete pod -l app.kubernetes.io/component=runner-scale-set-listener` (the controller recreates them with the metrics port); the node charts come from GKE and still work |
| `kubectl` refuses (`gke-gcloud-auth-plugin` not found, 403) | `gcloud components install gke-gcloud-auth-plugin`, the account in `gcloud config list` | Console → Kubernetes Engine → Workloads / Nodes shows the same pods and nodes |
| A runner node is preempted (Spot) during the demo | `kubectl get nodes` (the node is gone or `NotReady`), the job ends failed or cancelled | say it, re-run the job: the autoscaler brings a node back |
| `deploy-prd` does not start | waiting for a reviewer of the `prd` Environment (self-review prevented) | another member approves; or show the last tag deploy |
| `wif-isolation` red | which step: a prd step that **succeeded** is a real finding | show the provider condition (§4) and the last green run |

Rehearse §2 and §3 together at least once: the load test takes about 20 minutes from dispatch to the node count back to
1, and the timing of the dashboard decides where the jury sees each curve.
