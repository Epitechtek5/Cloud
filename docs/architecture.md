# Architecture

Two diagrams, with two different jobs:

| Diagram | Job | Source | Kept up to date by |
| --- | --- | --- | --- |
| **Reference diagram** (below, four figures) | explains the design: layers, flows, protocols, IAM boundaries, official Google Cloud icons | `architecture/reference/figures.py`, written by hand | the author of every pull request that changes the architecture (checkbox in the PR template) |
| **Deployed inventory** ([bottom of the page](#deployed-inventory-generated)) | proves what really exists: every resource of the deployed Terraform state | `terraform show -json` of `prd` and `dev` | the `architecture` workflow, after each production deployment |

The reference diagram is what we present at the defense. The inventory is what we compare it with when we review it
against the deployed project.

## Reference diagram

Four figures: the path of a request (the core of the subject), the retries, the CI/CD and foundation, and the
observability. Source: [`architecture/reference/figures.py`](architecture/reference/figures.py). Icons: the official
Google Cloud icon library, see [`architecture/icons/README.md`](architecture/icons/README.md) (origin, licence, why
they are copied).

How to read them:

- Requests go **one way**: Discord / web app, then the load balancer or API Gateway, then the proxies, then Pub/Sub,
  then the workers, then the data. The only way back is the real-time channel (red, dashed): the browser reads
  Firestore.
- **Every box is deployed**: the figures draw the Terraform of `dev`, which is what v1.2.0 runs in `prd` (see
  [Deployed parts](#deployed-parts)). Nothing planned is drawn.
- **Two zones**: yellow is the internet, blue is the Google Cloud project, where IAM authorises every call. Only the
  load balancer and API Gateway take traffic from the internet; the browser also reads Firestore, read only.
- Arrows: black = HTTPS or gRPC call, blue = Pub/Sub event, red dashed = real-time channel. Every label starts with
  the protocol.
- **IAM boundaries**: one service account per function and one per push subscription, with the permissions listed in
  [Service accounts](#service-accounts). A function never uses another function's account.

### 1. Path of a request

![Request path: Discord and the browser only enter through the load balancer and API Gateway; the proxies publish to Pub/Sub, which pushes to private workers that write to Firestore and Cloud Storage; the browser gets the pixels in real time from Firestore](architecture/reference/1-request-path.svg)

Not drawn, to keep the figure readable: `pixel-reader`, `command-worker`, `tile-renderer` and `snapshot-worker` also
read Firestore, and `command-worker` reads the `tiles` bucket for `/get`; `command-worker` and `draw-worker` answer
Discord through the interaction webhook too, like `snapshot-notifier`. Left out on purpose: the `health` function
(deploy smoke test) and `gateway-stub` (answers 501 on the unused `/tiles` route of the gateway).

### 2. Retries

![Pub/Sub retry cycle: a worker that answers 2xx acknowledges the message; otherwise Pub/Sub redelivers with a backoff of 10 to 600 seconds, and after 5 failures the message goes to the dead-letter topic of the channel](architecture/reference/2-retries.svg)

A function never retries by itself: Pub/Sub redelivers until the worker answers 2xx. A 400 (invalid message) is not
acknowledged either: it uses up its 5 attempts and lands in the dead-letter topic, where it stays visible for 14 days.
Settings per channel: [pubsub.md](pubsub.md).

### 3. CI/CD and foundation

![CI/CD and foundation: the self-hosted runners run in a private GKE cluster in prd and fetch their jobs from GitHub outbound through Cloud NAT; every job gets a short-lived Google token through Workload Identity Federation, without any key](architecture/reference/3-cicd-foundation.svg)

The nodes have no public IP: the runners fetch their jobs from GitHub outbound, through Cloud NAT. No pipeline holds a
key: each job exchanges its GitHub OIDC token for a Google token valid one hour, and the provider condition refuses
another repository or environment. PR jobs run on the `runners` pool; the jobs that carry rights (build, release) run
on `runners-trusted`, which only their pods tolerate. The `access` and `billing` stacks are applied by hand by an
Owner.

### 4. Observability

![Observability: logs, traces and metrics of the functions, the managed services and the cluster go to Cloud Logging, Cloud Trace and Cloud Monitoring; two dashboards and eight alert policies, sent to Discord through Pub/Sub and alert-notifier](architecture/reference/4-observability.svg)

The `correlation_id` is created in the proxy and follows the event through every worker: one filter in Logs Explorer,
or one trace in Cloud Trace, shows a Discord command or a brush stroke end to end. Details:
[observability.md](observability.md).

### Arrow by arrow

| Flow | From, to | Protocol | Who is authenticated, how | Terraform |
| --- | --- | --- | --- | --- |
| Static app | browser, load balancer, `frontend` bucket | HTTPS (HTTP is redirected with a 301) | public by design; the bucket stays private, only the load balancer agent reads it | `infra/serverless/frontend.tf` |
| Tiles | browser, load balancer + Cloud CDN `/tiles/*`, `tiles` bucket | HTTPS GET (`Cache-Control` 10 s, followed by the CDN) | public by design, like the app; the bucket stays private, only the load balancer agent reads it (`objectViewer`). No function serves the tiles | `tiles.tf` |
| Discord command | Discord, API Gateway `/discord/interactions` | HTTPS POST | the proxy verifies the Ed25519 signature of the raw body (no JWT: Discord sends none) | `gateway.tf`, `openapi/api.yaml.tftpl` |
| Login | browser, API Gateway `/auth/discord`, `auth-discord`, Discord | HTTPS, then OAuth2 code exchange | none yet (this call creates the session); the function checks the redirect URI against an allow-list, then signs the session JWT and the Firebase custom token as itself (`signJwt`) | `auth_discord.tf` |
| Drawing, reading | browser, API Gateway `/pixels`, proxies | HTTPS + `Authorization: Bearer <JWT>` | the gateway checks signature (keys published for the SA of `auth-discord`), `iss`, `aud`, `exp`: `401` otherwise | `gateway.tf` |
| Gateway to proxy | API Gateway, function | HTTPS + Google ID token (OIDC) | SA `api-gateway` holds `run.invoker` on each function, nobody else does | `modules/function` (`invokers`) |
| Publish | proxy or worker, Pub/Sub topic | gRPC (client library) | `roles/pubsub.publisher` on **that topic only** | `modules/pubsub` |
| Push | subscription, worker | HTTPS POST + OIDC token | the subscription signs as `push-<worker>`, the only account with `run.invoker` on the worker, which is `ALLOW_INTERNAL_ONLY` | `modules/pubsub` (`push`) |
| Dead letter | subscription, `<topic>.dlq` | Pub/Sub | after 5 failed deliveries, with exponential backoff 10 s to 600 s; the Pub/Sub service agent publishes | `modules/pubsub` |
| Storage write | worker, Firestore / bucket | gRPC / HTTPS | `datastore.user` or `datastore.viewer` (project level: Firestore has no finer IAM); on **one bucket only**: `objectUser` (`tile-renderer` on `tiles`), `objectCreator` (`snapshot-worker` on `snapshots`), `objectViewer` (`command-worker` on `tiles` for `/get`, `snapshot-notifier` on `snapshots`) | `*_worker.tf`, `tiles.tf`, `snapshots.tf` |
| Tile render | `pixel.processed`, `tile-renderer`, `tiles` bucket | Pub/Sub push, then HTTPS write | push as `push-tile-renderer`; the renderer coalesces the bursts per tile through leases in `tileState` | `tiles.tf` |
| Bucket event | `snapshots` bucket, `snapshot.ready` topic | GCS notification (`OBJECT_FINALIZE`) | the Cloud Storage service account publishes | `snapshots.tf` |
| Real time | Firestore, browser | Firestore listeners over HTTPS (WebChannel) | custom Firebase token minted by `auth-discord`; the rules allow reads only, never writes | `firestore.rules` |
| Secrets | function, Secret Manager | secret mounted as an environment variable | `secretAccessor` on the secrets of that function only | `modules/function` (`secret_env`) |
| Logs | function, Cloud Logging | stdout JSON with `correlation_id` | `logWriter` on its own SA | `modules/function` |
| Traces | function, Cloud Trace | OpenTelemetry (W3C `traceparent`, carried in the Pub/Sub attributes) | `cloudtrace.agent` on its own SA | `modules/function`, `app/functions/src/lib/otel.js` |
| Alerts | Cloud Monitoring, `monitoring.alert`, `alert-notifier`, Discord | Pub/Sub notification channel, push, then HTTPS webhook | the Monitoring service agent publishes on that topic only; `alert-notifier` reads the webhook URL with `secretAccessor` on `discord-alerts-webhook` only | `alerting.tf` |
| CI deploy | GitHub, Workload Identity Federation, `gha-deploy` | HTTPS OIDC | attribute condition: repository, owner and GitHub Environment | `infra/access/wif.tf` |
| CI runners | runners (GKE) to GitHub | HTTPS outbound through Cloud NAT | no ingress at all (deny-all firewall and NetworkPolicy) | `infra/foundation` |
| Runner secret | External Secrets Operator, Secret Manager | Secret Manager API | Kubernetes service account of the runners namespace, bound by Workload Identity to SA `arc-secrets`, which reads the GitHub App key only | `infra/foundation/runners_secrets.tf` |

### Service accounts

The IAM boundary of each function. Every `fn-*` account also has `logging.logWriter` and `cloudtrace.agent`
(`modules/function`); Firestore roles are project-level because Firestore has no per-collection IAM.

| Service account | Used by | Permissions, nothing else |
| --- | --- | --- |
| `fn-discord-proxy` | `discord-proxy` | `secretAccessor` on `discord-public-key`; publisher on `discord.command` |
| `fn-auth-discord` | `auth-discord` | `secretAccessor` on `discord-oauth-client-secret`; `serviceAccountTokenCreator` on itself (signs the session JWT and the Firebase custom token) |
| `fn-draw-proxy` | `draw-proxy` | publisher on `pixel.draw`; no Firestore role |
| `fn-pixel-reader` | `pixel-reader` | `datastore.viewer` |
| `fn-command-worker` | `command-worker` | `datastore.user`; `objectViewer` on `tiles` (`/get`); publisher on `pixel.draw`, `pixel.processed`, `snapshot.requested` |
| `fn-draw-worker` | `draw-worker` | `datastore.user`; publisher on `pixel.processed` |
| `fn-tile-renderer` | `tile-renderer` | `datastore.user`; `objectUser` on `tiles` |
| `fn-snapshot-worker` | `snapshot-worker` | `datastore.viewer`; `objectCreator` on `snapshots` |
| `fn-snapshot-notifier` | `snapshot-notifier` | `objectViewer` on `snapshots`; `serviceAccountTokenCreator` on itself (V4 signed URL) |
| `fn-alert-notifier` | `alert-notifier` | `secretAccessor` on `discord-alerts-webhook` |
| `fn-health`, `fn-gateway-stub` | `health`, `gateway-stub` | the common roles only |
| `push-<worker>` (one per subscription) | the push subscription of that worker | `run.invoker` on that worker only |
| `api-gateway` | API Gateway | `run.invoker` on the functions behind the gateway |

### What the diagram says about the constraints of the subject

- **Public entries**: the API Gateway and the load balancer, nothing else. The proxies are `ALLOW_ALL` at the network
  level (API Gateway reaches them through their `run.app` URL), but IAM refuses everyone except SA `api-gateway`: a
  direct call without that identity is refused (`401` or `403`). The workers are `ALLOW_INTERNAL_ONLY` **and** restricted to their push account.
- **Buckets are never public**: `public_access_prevention = enforced` on `frontend`, `tiles`, `snapshots` and
  `functions-source`. The load balancer reads `frontend` and `tiles` as its own service agent; a snapshot leaves its
  bucket only through a V4 signed URL valid for one hour.
- **VPC**: only the CI runners live in it. The functions are serverless and do not use a Serverless VPC connector,
  which is why the VPC only appears in figure 3 and has no arrow from the application.
- **Eventarc**: the API is enabled (Cloud Functions 2nd gen needs it) but no trigger is created, on purpose: an
  Eventarc trigger creates its own subscription, without our retry policy and dead-letter topic
  ([pubsub.md](pubsub.md)). The bucket event goes through a GCS notification to a topic instead.
- **Prd and dev**: same code, two Google Cloud projects. Prd runs in `europe-west9` (the gateway in `europe-west1`,
  the nearest region where API Gateway exists), dev in `europe-west1`. The runners cluster, Cloud NAT and ARC exist
  in prd only (since #55: dev is destroyed and re-created for the reproducibility checks).

### Deployed parts

State of `dev`, identical to v1.2.0 in `prd`. Every part is merged and deployed, so the diagram has no planned box
any more.

| Part | Terraform | Pull request |
| --- | --- | --- |
| VPC, subnets, firewall, Cloud NAT, WIF | `infra/foundation`, `infra/access` | before #126 |
| GKE runners cluster, ARC, two node pools (`runners`, `runners-trusted`) | `infra/foundation` | #86, #94, #151, #156 |
| Runner GitHub App key from Secret Manager (External Secrets) | `infra/foundation/runners_secrets.tf` | #136 |
| API Gateway, `health`, `gateway-stub`, `discord-proxy`, `auth-discord` | `infra/serverless` | before #126 |
| Pub/Sub topics and DLQs; push subscriptions | `modules/pubsub`, `pubsub.tf` | before #126; push with each worker (#126 to #129, #143), `monitoring.alert` in #155 |
| Firestore, rules, indexes, TTL, buckets, Secret Manager (data sources) | `firestore.tf`, `storage.tf`, `secrets.tf` | before #126 |
| Frontend hosting (bucket, load balancer, CDN) | `frontend.tf` | before #126 |
| `command-worker` | `command_worker.tf` | #126 |
| `draw-worker` | `draw_worker.tf` | #127 |
| `draw-proxy`, `pixel-reader`, real routes of `/pixels` | `pixels_api.tf` | #128 |
| `snapshot-worker`, `snapshot-notifier`, `snapshot.ready` | `snapshots.tf` | #129 |
| Application dashboard and log-based metrics | `monitoring.tf` | #130 |
| End-to-end tracing (Cloud Trace) | `modules/function`, `app/functions` | #131 |
| `tile-renderer`, `tiles` bucket behind the CDN, `/get` from the rasters | `tiles.tf` | #143 |
| Runners dashboard (nodes, pods, autoscaler) | `infra/foundation/monitoring.tf` | #153 |
| Alert policies, `monitoring.alert`, `alert-notifier` | `alerting.tf` | #155, #188, #191 |
| Billing budgets and alerts | `infra/billing` | #105 |

What the diagram leaves out on purpose: the duplicate of every resource in the other project, the IAM bindings of the
deploy accounts and the enabled APIs (they are in the deployed inventory below).

## Updating the diagram

Every pull request that changes the architecture (a new function, topic, bucket, route, service account, network
piece) edits `architecture/reference/figures.py` and the four SVGs in the same pull request. The checkbox
"architecture diagram updated" of the pull request template reminds you.

The figures are drawn with plain coordinates in that script (Python 3, no dependency). Regenerate them with:

```sh
python3 docs/architecture/reference/figures.py
```

Then open the four SVGs: check that every label is readable, that no label crosses an arrow or a box, and that the
legend is still right. They use system fonts only, so check them in a browser on GitHub too.

The `architecture` workflow also regenerates them after each production deployment and includes them in its pull
request, so the SVGs on `dev` cannot drift from the script for long.

Review checklist against the deployed production project (what the three members check together):

1. Every box exists in `prd` (Terraform state or console), with the same name and region.
2. Every arrow exists: the push subscriptions point to the right worker, the gateway routes to the right function.
3. Every function has its own service account and the permissions of [Service accounts](#service-accounts), nothing
   more.
4. No bucket and no function is reachable without going through the gateway or the load balancer.
5. Every function, topic and bucket of the [deployed inventory](#deployed-inventory-generated) has its box, or is
   listed as left out under figure 1.

## Deployed inventory (generated)

![Infrastructure inventory](architecture/architecture.svg)

The inventory is generated after every successful production deployment, from the deployed Terraform state, and
proposed through a pull request. It is **reviewed by a team member before merge**: the review stays mandatory. It
lists resources, grouped and labelled by a model; it does not show flows, protocols or IAM, which is why the reference
diagram is written by hand: those facts are not in the resource list (`terraform show` without attribute values).

- Source of truth: `terraform show -json` of the `foundation` and `serverless` stacks (`prd` and `dev`).
- Files in `docs/architecture/`: `architecture.svg` (rendered), `architecture.d2` (source), `architecture.json`
  (grouping and labels returned by the model, already verified).
- Workflow: `.github/workflows/architecture.yml`, scripts in `.github/scripts/architecture/`.

### How it works

1. `extract` reads the state and keeps only resource addresses, types, names and references. Attribute values
   are dropped because they can contain sensitive data.
2. `generate` asks `claude-haiku-5-5` to group the resources (network, compute, data, observability), label them
   and list the links. The answer is JSON, and the job fails if it cites a resource that is not in the state.
3. `publish` renders the JSON to D2 with our own script (sorted output, fixed groups, so diffs stay small),
   renders the SVG, regenerates the reference figures too and opens a PR against `dev`.

The model never writes executable code, which is why the source format is D2 rather than the Python `diagrams`
library: nothing returned by the model is ever run.

### Configuration

- `ANTHROPIC_API_KEY`: secret of the `prd` GitHub Environment. Set a spending limit on the key.
- `RELEASE_APP_ID`, `RELEASE_APP_PRIVATE_KEY`: repository secrets, shared with the release workflow (the app needs
  Pull requests: write to open the PR).
- Check the model identifier in the API documentation if it changes (the repository variable `ARCH_MODEL` overrides it).

To try it without a release, run the `architecture` workflow manually (Actions, `architecture`, Run workflow) **from `dev` or from a `v*` tag**: the `dev` environment, read by `extract (dev)`, refuses other branches such as `main`.
