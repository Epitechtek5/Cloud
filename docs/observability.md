# Observability

Subject 04, C08. Two dashboards, both as code and applied by the pipeline: the serverless application (#73, below) and
the runners cluster with its node autoscaling ([#72](#cluster-and-runners-dashboard-72)), and the alerting of both
([#75](#alerting-75)), routed to Discord.

## Application dashboard (#73)

Dashboard as code: `infra/serverless/modules/dashboard`, instantiated in `infra/serverless/monitoring.tf` and applied
by the pipeline with the rest of the stack, so dev and prd each have one ("Pixel canvas · serverless application
(<env>)"). Its URL is the `app_dashboard_url` output. Never edit it in the console: the next apply overwrites it.

| Row | Charts | What to look for |
| --- | --- | --- |
| Functions (Cloud Run) | requests/s, 5xx/s, latency p50/p95/p99, instances, max concurrency, 429 (max instances reached) per function | a burst = requests and instances rising together; 429 = the cost ceiling (`max_instances`) is hit |
| Queues | backlog (`num_undelivered_messages`), oldest unacked age, push ack latency p95, push responses by class, per subscription | a backlog that rises then drains is normal under load; one that keeps growing means the worker is too slow or failing |
| DLQ | messages waiting in each `<channel>.dlq.sub`, messages dead-lettered per minute | anything above 0 is a message that failed 5 times: inspect it (below) |
| API Gateway | requests by response class, latency p50/p95/p99 | 4xx are mostly expired JWTs (401) or invalid batches (400) |
| Firestore, buckets | reads/writes/deletes per second, API errors by code, bucket operations | writes follow accepted pixels; `ABORTED` errors are contended transactions (the draw worker uses none since #180: a quota conflict is retried in the call and shows as the `attempt` attribute of the `firestore reserve quota` span) |
| Application | draw batches by outcome, rejected batches by user, function errors, refused admin commands | log-based metrics below |

### Log-based metrics (`monitoring.tf`)

| Metric | Source log line | Labels |
| --- | --- | --- |
| `draw_batches` | draw worker `batch applied` | `reason`: empty (all accepted), `rate_limited`, `paused` |
| `draw_rejected_batches` | same, with a rejection | `user_id` (who hits the rate limit) |
| `admin_refusals` | command worker `admin command refused` | none |
| `function_errors` | any `ERROR` line of an application function | none (chart grouped by function) |

`function_errors`, the function charts and the error-rate and saturation alerts cover the functions listed in
`local.app_functions` (`monitoring.tf`): a new function must be added there, or it is invisible to all of them.

The log-based metrics rely on the structured logs of `app/functions/src/lib/logger.js` (`jsonPayload.message`,
`reason`, `user_id`): renaming one of these messages breaks its metric.

### Demo

1. **Brush burst**: draw with the brush in the web app (or the load test of #76). Within a minute: requests and
   instances of `draw-proxy` and `draw-worker` rise, the `pixel.draw.sub` backlog rises then drains, Firestore writes
   follow, then `tile-renderer` and the `pixel.processed.sub` backlog (the rasters of the touched tiles), and
   `draw_batches` shows `rate_limited` once a user passes 20 pixels per minute.
2. **Forced failure**: `scripts/demo-dlq-failure.sh <project_id> [channel]` publishes a broken message. The worker
   answers `400` five times (visible in *function errors* and *push responses* `4xx`), then the message lands in
   `<channel>.dlq.sub` and shows in the **DLQ** row. Inspect it with
   `gcloud pubsub subscriptions pull <channel>.dlq.sub --limit 5`; add `--auto-ack` to clear it.

### Checks

- `terraform test` in `infra/serverless/modules/dashboard` (mocked provider, run by `ci-terraform`): every row is
  present, the DLQ widget watches every dead-letter subscription, the metrics the issue asks for are queried, p99 is
  shown, tiles do not overlap.
- The rendered dashboard JSON was checked against the Monitoring API with `validateOnly=true` (nothing created).

## End-to-end tracing (#74)

Each function starts the OpenTelemetry SDK on Cloud Run (`app/functions/src/lib/otel.js`) and exports its spans to
**Cloud Trace**. The function service accounts already have `roles/cloudtrace.agent` (module `function`). Spans are
created with the OpenTelemetry API only (`src/lib/trace.js`): without the SDK (tests, local runs) they are no-ops.

One user action is **one trace**:

```
POST /pixels (draw-proxy, SERVER, child of the gateway's traceparent / X-Cloud-Trace-Context)
└─ pixel.draw publish (PRODUCER)          traceparent copied into the Pub/Sub message attributes
   └─ pixel.draw process (draw-worker, CONSUMER)
      ├─ firestore reserve quota (CLIENT)     the wait for the user's group and its reservation (attributes `batches`:
      │                                       batches of the group, `attempt`: attempts it took on quota conflicts)
      ├─ firestore write pixels (CLIENT)
      └─ pixel.processed publish (PRODUCER)

POST /discord/interactions (discord-proxy) → discord.command publish → discord.command process (command-worker)
   → [/draw] pixel.draw publish → pixel.draw process → discord PATCH webhook (CLIENT)
   → [/snapshot] snapshot.requested publish → snapshot.requested process (snapshot-worker)
        → firestore stream pixels, gcs upload snapshot
        → snapshot.ready process (snapshot-notifier, parent carried in the object metadata)
             → iam signBlob (V4 signed URL), discord PATCH webhook
```

- **Propagation**: W3C `traceparent` / `tracestate` (and Google's `X-Cloud-Trace-Context` on input). The publisher
  injects them into the message attributes, `createPushHandler` extracts them. The snapshot notifier is triggered by
  the bucket, so the worker writes them into the object's custom metadata.
- **Sampling**: every new trace is kept, and so is every child of a sampled parent. A child of an *unsampled* parent
  (Cloud Run samples few incoming requests) is kept with `TRACE_SAMPLE_RATIO`, 1 by default, so that any `/draw` or
  brush stroke can be followed during the demo. Lower it on prd if the Trace quota matters. `OTEL_SDK_DISABLED=true`
  turns tracing off.
- **Export**: batched, and flushed **before the response leaves**: a worker flushes before it acks its message, and the
  HTTP entry points (`tracedHttp`) hold `res.end` until their SERVER span is exported. With request-only CPU (the Cloud
  Run default) an instance gets no CPU once it has answered, so a flush after the response would stay frozen until the
  next request. Also flushed on `SIGTERM`. A failing exporter never fails a request.
- **No secrets in spans**: the Discord interaction token is in the webhook URL, which is never recorded (method and
  status only).

### Logs ↔ traces

Every log line of a request carries `trace_id`, `span_id`, `trace_sampled` and `logging.googleapis.com/trace`, taken
from the active span. In Logs Explorer, *Show entries for this trace* lists the lines of every function involved, and
Cloud Trace shows the lines under each span.

### Logs Explorer queries

Saved queries need `logging.queries.share`, which only `roles/logging.admin` holds; the deployer does not get that
role. These queries are therefore kept here: paste them, then *Save* them as shared queries from the console.

| Purpose | Query |
| --- | --- |
| Everything about one request (`X-Correlation-Id` of the response, or `correlation_id` of a span) | `jsonPayload.correlation_id="<id>"` |
| One trace, every function | `trace="projects/<project_id>/traces/<trace_id>"` |
| Errors of the application | `resource.type="cloud_run_revision" severity>=ERROR jsonPayload.function:*` |
| Messages failing (retried, then dead-lettered) | `jsonPayload.message="processing failed, the message will be retried"` |
| Rate-limited users | `jsonPayload.message="batch applied" jsonPayload.reason="rate_limited"` |
| Refused admin commands | `jsonPayload.message="admin command refused"` |
| One user's activity | `jsonPayload.user_id="<discord id>"` |

### Demo

1. Draw a pixel with `/draw` (or the brush) and copy the `X-Correlation-Id` from the response or a log line.
2. Logs Explorer → `jsonPayload.correlation_id="<id>"` → open a line → *View trace details*.
3. The waterfall shows the proxy, the publish, the queue wait (gap between publish and process), the worker, its
   Firestore transaction and the Discord answer, all in one trace.

### Checks

`test/lib/trace.test.js` runs an in-memory SDK: a brush stroke and a `/draw` each produce a single trace with the
expected parent → child chain, logs carry the trace, a failing worker records the exception on its span, and the
Discord token never reaches a span attribute. `test/lib/otel.test.js` covers the SDK start (service name, sampling of
unsampled parents, flush).

## Cluster and runners dashboard (#72)

Dashboard as code: `infra/foundation/modules/cluster_dashboard`, instantiated in `infra/foundation/monitoring.tf` and
applied by the pipeline with the cluster, so it exists where the runners cluster does (prd): "CI runners · cluster and
node autoscaling (huiledecloud-prd-runners)". Its URL is the `cluster_dashboard_url` output of `infra/foundation`.
Never edit it in the console: the next apply overwrites it.

### Choice: Cloud Monitoring and Google Managed Service for Prometheus

The subject accepts both. We keep **Cloud Monitoring dashboards** and let **Google Managed Service for Prometheus**
(managed collection, `monitoring_config.managed_prometheus` in `gke.tf`) scrape the ARC metrics, rather than running
Prometheus and Grafana in the cluster:

| Criterion | Prometheus + Grafana in the cluster | Cloud Monitoring + managed Prometheus (chosen) |
| --- | --- | --- |
| Footprint on the runner nodes | a Prometheus server, Grafana, kube-state-metrics, node-exporter and a persistent volume, on nodes sized for 2 runners each | GKE runs the collectors; the node, pod and container metrics are GKE system metrics, already collected |
| Survives the cluster | no: metrics and dashboards go with a destroy of prd, or with a preempted Spot node | yes: series and dashboard live in the project, the history of a scale-down is still there when the node is gone |
| Access | Grafana needs an ingress and its own users, while the cluster has no ingress at all (private nodes, deny-all) | Google IAM, already in place: the team and the instructor (Editor) open it in the console |
| One place | a second tool next to the serverless dashboard (#73) and the logs | same console as #73, the logs panels and the autoscaler logs |
| As code | Grafana provisioning (JSON in a ConfigMap) plus the Helm chart | `google_monitoring_dashboard`, same pattern and tests as #73 |
| Cost | the CPU and RAM it takes on the nodes, all month | billed per ingested sample: only the `gha_*` series the dashboard reads are kept, scraped every 60 s (a few hundred series); system metrics are free |

What we give up: Prometheus alerting rules and the community Grafana dashboards. PromQL itself stays: the runner charts
are PromQL queries on the managed Prometheus series.

### Where each series comes from

| Source | What | How it gets there |
| --- | --- | --- |
| GKE system metrics (`kubernetes.io/*`) | node CPU and memory, allocatable and requested cores, container uptime (pods per namespace) | `monitoring_config.enable_components = ["SYSTEM_COMPONENTS"]` |
| Compute Engine metrics | node count per node pool | the node VMs carry the GKE labels `goog-k8s-cluster-name` and `goog-k8s-node-pool-name` |
| ARC listener (`gha_*`) | jobs assigned and running, runners desired, busy and idle, jobs completed by result, per scale set (`name` label) | `metrics` block in `k8s/runners/controller-values.yaml`, scraped every 60 s by the PodMonitoring `arc` of `arc-systems` (`k8s/runners/arc-metrics`) |
| ARC controller (`gha_controller_*`) | runner pods pending, running, failed | same |
| Cluster autoscaler visibility logs | scale-up and scale-down decisions | log-based metrics `gke_autoscaler_scale_ups` and `gke_autoscaler_scale_downs` (`monitoring.tf`), and a logs panel |

The PodMonitoring keeps only the `gha_*` series of the dashboard (`keep` in `k8s/runners/arc-metrics/values.yaml`): the
job duration histograms (one series per job name, event and bucket) and the Go runtime metrics are dropped before
ingestion. Add a name there before charting another ARC metric.

### Reading guide

| Row | Charts | What to look for |
| --- | --- | --- |
| Runners | jobs running and pending, runner pods desired / pending / running, per scale set | pending jobs = handed to the scale set by GitHub, no runner yet; pending runner pods = they do not fit the nodes |
| Nodes and autoscaler | node count per pool with each pool's ceiling (threshold lines), scale-up and scale-down decisions per minute | a scale-up bar, then the count rising; after the burst, a scale-down bar and the count back to the minimum. It never crosses its threshold line: that is the cost ceiling |
| Nodes | CPU and memory per node, as a share of allocatable | a new node appears as a new line; the runner pods load it |
| Pods, cluster | pods per namespace, CPU requested per namespace against allocatable | `arc-runners` follows the jobs; requests reaching allocatable is what triggers a scale-up (the autoscaler looks at requests, not at CPU usage) |
| Runners | busy and idle runners, jobs completed per minute by result | idle stays 0 (`minRunners = 0`, one job per pod); failed jobs show here |
| Logs | autoscaler decisions, runner jobs started and completed, ARC warnings and errors | the raw events behind the charts, searchable |

### Runner activity logs (C04 §4.4)

The cluster sends its system and workload logs to Cloud Logging (`logging_config` in `gke.tf`): every runner pod, the
listener and the controller stay searchable after the pod is gone. Queries for Logs Explorer (project
`huiledecloud-cloudnative-prd`):

| Purpose | Query |
| --- | --- |
| Jobs taken and finished by the runners | `resource.type="k8s_container" resource.labels.namespace_name="arc-runners" resource.labels.container_name="runner" textPayload=~"Running job\|completed with result"` |
| One job, by name | `resource.labels.namespace_name="arc-runners" textPayload:"<job name>"` |
| Everything a runner pod printed (runner and dind) | `resource.labels.namespace_name="arc-runners" resource.labels.pod_name="<pod>"` |
| Listener: jobs received, runners asked for | `resource.labels.namespace_name="arc-systems" labels."k8s-pod/app_kubernetes_io/component"="runner-scale-set-listener"` |
| Controller: runner pods created and deleted | `resource.labels.namespace_name="arc-systems" labels."k8s-pod/app_kubernetes_io/part-of"="gha-rs-controller"` |
| Autoscaler decisions | `logName="projects/huiledecloud-cloudnative-prd/logs/container.googleapis.com%2Fcluster-autoscaler-visibility"` |
| Scale-ups only (which pool, how many nodes) | same, plus `jsonPayload.decision.scaleUp:*` |
| Scale-up refused (pool at its ceiling) | same, plus `jsonPayload.noDecisionStatus.noScaleUp:*` |

### Demo: N parallel jobs

1. Open the dashboard (`cluster_dashboard_url`, or Monitoring → Dashboards), time range **1 hour**, auto-refresh on.
2. Run the `runners-load` workflow (Actions → runners-load → Run workflow, or
   `gh workflow run runners-load.yml -f jobs=6 -f minutes=8`). Each job holds a PR runner for that long and keeps one
   core busy; it runs no repository code and has no credential.
3. What shows, with the prd sizing (runners pool 1 → 3 `e2-standard-4` nodes, 2 runners per node, at most 4 PR
   runners):
   - **within a minute**: 6 jobs pending, 4 runner pods desired (`runners_max_runners`), most of them pending;
   - **1 to 3 minutes**: scale-up decisions, the `runners` node count rising towards 3 (never above its threshold
     line), runner pods running, CPU of the new nodes rising, more `arc-runners` pods; the 2 extra jobs wait until a
     runner frees up;
   - **after the jobs**: runner pods back to 0, then, after about 10 minutes with the nodes underused (the default
     scale-down delay of the GKE autoscaler), scale-down decisions and the node count back to 1.
4. The logs panels show the matching autoscaler events (`increasedMigs` with `requestedNodes`, then
   `nodesToBeRemoved`) and one "Running job" / "completed with result" pair per job.

### Checks

- `terraform test` in `infra/foundation/modules/cluster_dashboard` (mocked provider, run by `ci-terraform`): every
  row is present, the metrics the issue asks for are queried, every chart is scoped to the runners cluster, each node
  pool has its ceiling line, the three logs panels exist, tiles do not overlap.
- The rendered dashboard JSON was checked against the Monitoring API with `validateOnly=true` (nothing created).
- `helm lint` and `helm template` of `k8s/runners/arc-metrics`. The PodMonitoring selector and the `metrics` port name
  were checked against the ARC 0.15.1 sources (controller chart labels, listener pod builder).
- If the `gha_*` charts stay empty after the first deploy with metrics, the listener pods were created before the
  controller had its metrics flags: delete them, the controller recreates them with the metrics port
  (`kubectl -n arc-systems delete pod -l app.kubernetes.io/component=runner-scale-set-listener`). Check the scrape
  with `kubectl -n arc-systems describe podmonitoring arc`.

## Alerting (#75)

"Monitoring without alerting is logging that no one reads" (C08 §7). Alert policies as code in
`infra/serverless/alerting.tf`, applied with the stack on dev and prd, routed to the team's **Discord** channel.

```
alert policy ─▶ notification channel (Pub/Sub) ─▶ monitoring.alert ─▶ monitoring.alert.sub (retry, DLQ)
                                                                          └─▶ alert-notifier ─▶ Discord webhook
```

- Cloud Monitoring has no Discord channel, and its webhook channel sends a JSON body Discord refuses. The policies
  therefore notify a **Pub/Sub channel**, and the `alert-notifier` function (`app/functions/src/alerts/notifier.js`)
  posts each incident as an embed: red/orange/yellow by severity while it fires, green once resolved, with the
  runbook of the policy ("First actions") and a link to the incident. It never pings anyone.
- `monitoring.alert` is a channel of the catalog like the others: an alert that cannot be posted is retried, then
  kept 14 days in `monitoring.alert.dlq.sub`. Nothing is lost.
- The webhook URL is a credential (anyone holding it can post): it is the `discord-alerts-webhook` secret, whose
  container belongs to `infra/access`. The notifier reads it at the first alert, so the function deploys before the
  secret has a version; until then the alerts wait in the DLQ.
- `alert_emails` (`TF_VAR_alert_emails`, not in the tfvars of this public repository) adds an email channel to every
  policy: the fallback if the Discord path itself is broken.

### Setup (once per environment)

1. Discord: *Server Settings → Integrations → Webhooks → New Webhook*, pick the alert channel, *Copy Webhook URL*.
2. `terraform -chdir=infra/access apply` (creates the `discord-alerts-webhook` container), then add the value:
   `printf '%s' "$WEBHOOK_URL" | gcloud secrets versions add discord-alerts-webhook --project <project_id> --data-file=-`
3. Deploy (pipeline). Check the path: `scripts/test-alert-discord.sh <project_id>` posts a test incident within seconds,
   `--resolved` its closing message.

### Policies

Thresholds are the variable `alert_thresholds` (`alerting.tf`), set per environment in `<env>.tfvars`: low on dev so
that each alert can be triggered on purpose.

| Policy | Kind | Condition (dev / prd) | Trigger it on purpose |
| --- | --- | --- | --- |
| Functions: error rate | application | > 3 / 10 ERROR lines of a function in 5 min (`function_errors` log metric) | `scripts/demo-dlq-failure.sh <project_id>`: 5 refused deliveries |
| Proxies: acknowledgement latency | application | p95 of `draw-proxy` / `discord-proxy` > 2000 ms for 5 min (Discord gives up at 3 s) | lower `proxy_latency_p95_ms` below the cold-start latency, then draw after a pause |
| Queues: backlog not drained | application | oldest unacked message of a pushed subscription > 120 / 300 s for 5 min | pause the worker: `gcloud pubsub subscriptions modify-push-config pixel.draw.sub --push-endpoint=""` (now a pull subscription), draw, wait; the next apply restores the push |
| **DLQ: dead-lettered messages** | application | any message in a `<channel>.dlq.sub` | `scripts/demo-dlq-failure.sh <project_id>` (**the defense alert**) |
| Functions: saturation | resource | p99 memory > 85 % for 5 / 10 min, or > 1 / 20 requests refused with 429 (max instances) in 5 min | a brush burst or the load test (#76) on dev: `draw-proxy` hits `max_instances` |
| CI runners: node saturation | resource | CPU or memory > 90 % of allocatable on a runner node for 10 min | prd only (the runners cluster lives there): a heavy CI run |
| CI runners: cluster at max nodes | resource | node count at the ceiling (`runners_max_nodes`, 4) for 10 min | prd only: queue more jobs than 4 nodes hold |
| CI runners: jobs pending | resource | cluster autoscaler `noScaleUp` decision (pods pending, no node can be added) | prd only: same as above |

Each policy carries its runbook (`documentation`): what it means and the first actions, shown in the Discord message
and in the incident. `monitoring.alert.dlq.sub` in the DLQ alert means the alerts themselves did not reach Discord:
check the secret (email still works). An error-rate or saturation alert on `alert-notifier` itself goes through the
same broken path: it waits in that DLQ and only reaches the email channel.

### Defense demo

1. Before: the Discord alert channel is open; the DLQ of the demo channel is empty
   (`gcloud pubsub subscriptions pull pixel.draw.dlq.sub --auto-ack --limit 10`).
2. `scripts/demo-dlq-failure.sh <project_id>`: the draw worker refuses the broken message 5 times (backoff), then
   Pub/Sub moves it to `pixel.draw.dlq`.
3. About 2 minutes after the message lands (metric sampling and alignment), Discord shows
   🔴 **FIRING · [dev] DLQ: dead-lettered messages**, with the subscription and the first actions; the
   "Functions: error rate" alert (🟠) usually comes with it.
4. Clear the DLQ (`--auto-ack`): the incident closes and Discord shows ✅ **RESOLVED** a few minutes later.

### Checks

- `test/alerts/notifier.test.js`: an incident becomes the expected embed (open/closed, severity, Discord limits, no
  mention), a Discord or secret failure answers 500 (retried, then dead-lettered), the webhook URL is never logged.
- `terraform validate` of `infra/serverless`; `modules/pubsub` tests include the `monitoring.alert` channel.
