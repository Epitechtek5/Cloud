# Alerting (#75): "monitoring without alerting is logging that no one reads"
# (C08 §7). Alert policies as code, on the application and on the resources,
# routed to the team's Discord channel. Reading guide, runbooks and the demo:
# docs/observability.md, "Alerting".
#
#   alert policy -> notification channel (Pub/Sub) -> monitoring.alert
#     -> monitoring.alert.sub (retry, DLQ) -> alert-notifier -> Discord webhook
#
# Cloud Monitoring has no Discord channel, and a raw webhook channel sends a
# JSON Discord refuses. The Pub/Sub channel gives the alerts the retry policy
# and the dead-letter queue of every channel (modules/pubsub): an alert that
# cannot be posted is kept 14 days in monitoring.alert.dlq.sub, never lost.
# alert_emails adds an email channel next to it, the fallback if the Discord
# path itself is broken.

variable "alert_thresholds" {
  type = object({
    # Application
    function_errors        = optional(number, 5)    # ERROR log lines of the functions, per function, in 5 min
    proxy_latency_p95_ms   = optional(number, 2000) # p95 of the proxies; Discord gives up after 3 s
    queue_oldest_unacked_s = optional(number, 300)  # age of the oldest unacked message of a subscription
    dlq_messages           = optional(number, 0)    # messages waiting in a dead-letter subscription
    # Resources
    function_memory_ratio    = optional(number, 0.85) # p99 memory utilization of a function instance
    function_throttled       = optional(number, 10)   # 429 (max_instances reached), per function, in 5 min
    runner_node_cpu_ratio    = optional(number, 0.9)  # allocatable CPU used on a runner node
    runner_node_memory_ratio = optional(number, 0.9)  # allocatable memory used on a runner node
    # How long a resource condition must hold (seconds): a short burst is not saturation.
    saturation_duration_s = optional(number, 600)
  })
  default     = {}
  description = "Thresholds of the alert policies, per environment (<env>.tfvars). Every field is optional"
}

variable "alert_emails" {
  type        = list(string)
  default     = []
  description = "Email addresses notified by every alert policy, next to Discord (fallback channel). Pass them with TF_VAR_alert_emails rather than in a tfvars file of this public repository"
}

variable "runners_cluster_name" {
  type        = string
  default     = null
  description = "GKE cluster of the self-hosted CI runners in this project (infra/foundation, prd only). Null: no runner alerts"
}

variable "runners_max_nodes" {
  type        = number
  default     = 4
  description = "Node ceiling of the runners cluster, both pools together (foundation: runners_max_nodes + runners_trusted_max_nodes)"
}

locals {
  t = var.alert_thresholds

  alert_one_of = {
    functions = join(", ", [for f in local.app_functions : "\"${f}\""])
    proxies   = join(", ", ["\"${module.draw_proxy.service_name}\"", "\"discord-proxy\""])
    # Only the subscriptions a worker consumes: a pull one without a consumer
    # yet (pixel.processed) would keep the alert open.
    subs = join(", ", [for c in module.pubsub.push_channels : "\"${c}.sub\""])
    dlqs = join(", ", [for c in keys(module.pubsub.dlq_subscriptions) : "\"${c}.dlq.sub\""])
  }
  alert_run = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = one_of(${local.alert_one_of.functions})"

  alert_channels = concat(
    [google_monitoring_notification_channel.discord.id],
    [for c in google_monitoring_notification_channel.email : c.id],
  )

  # Container owned by infra/access (persistent.tf). Named here rather than read
  # with a data source: a plan must not fail before infra/access is applied
  # (the check below warns instead); the apply does, on the IAM binding.
  alert_webhook_secret = "discord-alerts-webhook"

  # Cloud Monitoring's service agent publishes the notifications on the topic.
  monitoring_agent = "service-${data.google_project.this.number}@gcp-sa-monitoring-notification.iam.gserviceaccount.com"

  runner_alerts = var.runners_cluster_name == null ? {} : { (var.runners_cluster_name) = true }
  runner_node   = "resource.type = \"k8s_node\" AND resource.labels.cluster_name = \"${coalesce(var.runners_cluster_name, "-")}\""
}

# --- alert-notifier -------------------------------------------------------------

resource "google_service_account" "alert_push" {
  project      = var.project_id
  account_id   = "push-alert-notifier"
  display_name = "Pub/Sub push to alert-notifier"
  description  = "Signs the push requests of monitoring.alert.sub to the alert notifier"
}

module "alert_notifier" {
  source = "./modules/function"

  project_id  = var.project_id
  region      = var.region
  name        = "alert-notifier"
  description = "Posts the incidents of the alert policies to the team's Discord channel (monitoring.alert)"
  runtime     = var.functions_runtime
  entry_point = "alertNotifier"

  source_bucket            = google_storage_bucket.functions_source.name
  source_object            = google_storage_bucket_object.functions_source.name
  docker_repository        = google_artifact_registry_repository.functions.id
  build_service_account_id = google_service_account.functions_build.id

  # The webhook URL is read at the first alert, not injected with secret_env: a
  # revision cannot start on a secret without a version, and the alerting must
  # deploy on a fresh environment. Without a version, alerts wait in the DLQ.
  environment_variables = {
    ALERT_WEBHOOK_SECRET = local.alert_webhook_secret
    ALERT_ENV            = var.env
  }

  ingress         = "ALLOW_INTERNAL_ONLY"
  invokers        = [google_service_account.alert_push.member]
  timeout_seconds = 20
  max_instances   = 1

  depends_on = [
    time_sleep.functions_build_iam,
  ]
}

# This secret only, not project-wide access.
resource "google_secret_manager_secret_iam_member" "alert_notifier_webhook" {
  project   = var.project_id
  secret_id = local.alert_webhook_secret
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${module.alert_notifier.service_account_email}"
}

# A missing container is a warning at plan time, not an error: the PR that adds
# it is planned before infra/access is applied.
check "alert_webhook_secret" {
  data "google_secret_manager_secret" "alert_webhook" {
    project   = var.project_id
    secret_id = local.alert_webhook_secret
  }

  assert {
    condition     = data.google_secret_manager_secret.alert_webhook.secret_id == local.alert_webhook_secret
    error_message = "Secret ${local.alert_webhook_secret} not found: apply infra/access first, then add the Discord webhook URL as its value (docs/observability.md, Alerting)."
  }
}

# --- Notification channels ------------------------------------------------------

resource "google_monitoring_notification_channel" "discord" {
  project      = var.project_id
  display_name = "Discord alerts (${var.env}, via monitoring.alert)"
  description  = "Pub/Sub topic read by the alert-notifier function, which posts to the team's Discord channel"
  type         = "pubsub"
  labels = {
    topic = module.pubsub.topics["monitoring.alert"]
  }
}

# The service agent is created with the first Pub/Sub channel of the project:
# bound after it, on this topic only.
resource "google_pubsub_topic_iam_member" "monitoring_publishes_alerts" {
  project = var.project_id
  topic   = module.pubsub.topic_names["monitoring.alert"]
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${local.monitoring_agent}"

  depends_on = [google_monitoring_notification_channel.discord]
}

resource "google_monitoring_notification_channel" "email" {
  for_each = toset(var.alert_emails)

  project      = var.project_id
  display_name = "Alerts by email (${var.env}): ${each.value}"
  type         = "email"
  labels = {
    email_address = each.value
  }
}

# --- Application ----------------------------------------------------------------

resource "google_monitoring_alert_policy" "function_errors" {
  project      = var.project_id
  display_name = "[${var.env}] Functions: error rate"
  combiner     = "OR"
  severity     = "ERROR"

  conditions {
    display_name = "ERROR log lines of a function above ${local.t.function_errors} in 5 min"
    condition_threshold {
      filter          = "metric.type = \"logging.googleapis.com/user/${google_logging_metric.function_errors.name}\" AND resource.type = \"cloud_run_revision\""
      comparison      = "COMPARISON_GT"
      threshold_value = local.t.function_errors
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
        group_by_fields      = ["resource.label.service_name"]
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    subject   = "[${var.env}] A function logs errors: $${resource.label.service_name}"
    mime_type = "text/markdown"
    content   = <<-EOT
      **What it means**: a function wrote more than ${local.t.function_errors} ERROR lines in 5 minutes: failed messages (retried, then dead-lettered), invalid messages, an upstream failure (Firestore, Discord).
      1. Logs Explorer: `resource.type="cloud_run_revision" severity>=ERROR resource.labels.service_name="<function>"`, read `jsonPayload.err` and `reason`.
      2. Follow one failing request with its `jsonPayload.correlation_id` (one trace, every function).
      3. Messages that failed 5 times are in `<channel>.dlq.sub` (DLQ alert); fix, then replay them.
    EOT
  }

  notification_channels = local.alert_channels
  user_labels           = { env = var.env, kind = "application" }
}

# The acknowledgement latency the users feel: Discord drops an interaction not
# answered within 3 s, the web app waits on POST /pixels.
resource "google_monitoring_alert_policy" "proxy_latency" {
  project      = var.project_id
  display_name = "[${var.env}] Proxies: acknowledgement latency"
  combiner     = "OR"
  severity     = "WARNING"

  conditions {
    display_name = "p95 latency of a proxy above ${local.t.proxy_latency_p95_ms} ms"
    condition_threshold {
      filter          = "metric.type = \"run.googleapis.com/request_latencies\" AND resource.type = \"cloud_run_revision\" AND resource.labels.service_name = one_of(${local.alert_one_of.proxies})"
      comparison      = "COMPARISON_GT"
      threshold_value = local.t.proxy_latency_p95_ms
      duration        = "300s"
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_PERCENTILE_95"
        group_by_fields      = ["resource.label.service_name"]
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    subject   = "[${var.env}] Slow acknowledgement: $${resource.label.service_name}"
    mime_type = "text/markdown"
    content   = <<-EOT
      **What it means**: the p95 of a proxy stayed above ${local.t.proxy_latency_p95_ms} ms for 5 minutes. Discord gives up after 3 s ("The application did not respond").
      1. Dashboard, Functions row: cold starts (instances rising from 0) or 429 (max instances reached)?
      2. Cloud Trace: open a slow `POST /discord/interactions` or `POST /pixels`, find the long span (publish, secret read).
      3. Cold starts: consider `min_instances = 1` on that proxy (cost). Saturation: raise `max_instances`.
    EOT
  }

  notification_channels = local.alert_channels
  user_labels           = { env = var.env, kind = "application" }
}

resource "google_monitoring_alert_policy" "queue_backlog" {
  project      = var.project_id
  display_name = "[${var.env}] Queues: backlog not drained"
  combiner     = "OR"
  severity     = "WARNING"

  conditions {
    display_name = "Oldest unacked message older than ${local.t.queue_oldest_unacked_s} s"
    condition_threshold {
      filter          = "metric.type = \"pubsub.googleapis.com/subscription/oldest_unacked_message_age\" AND resource.type = \"pubsub_subscription\" AND resource.labels.subscription_id = one_of(${local.alert_one_of.subs})"
      comparison      = "COMPARISON_GT"
      threshold_value = local.t.queue_oldest_unacked_s
      duration        = "300s"
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MAX"
        cross_series_reducer = "REDUCE_MAX"
        group_by_fields      = ["resource.label.subscription_id"]
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    subject   = "[${var.env}] Backlog: $${resource.label.subscription_id}"
    mime_type = "text/markdown"
    content   = <<-EOT
      **What it means**: a message has been waiting more than ${local.t.queue_oldest_unacked_s} s in a subscription: its worker is too slow, failing (retries with backoff) or not deployed (pull subscription).
      1. Dashboard, Queues row: backlog growing or draining? Push responses 4xx/5xx?
      2. Worker logs (`severity>=ERROR`) for that channel; a failing message ends in the DLQ after 5 attempts.
      3. Throughput: worker `max_instances` reached (429 on the Functions row)?
    EOT
  }

  notification_channels = local.alert_channels
  user_labels           = { env = var.env, kind = "application" }
}

# The defense alert: scripts/demo-dlq-failure.sh lands a message in a DLQ, the
# Discord message follows a few minutes later.
resource "google_monitoring_alert_policy" "dlq" {
  project      = var.project_id
  display_name = "[${var.env}] DLQ: dead-lettered messages"
  combiner     = "OR"
  severity     = "CRITICAL"

  conditions {
    display_name = "Messages waiting in a dead-letter subscription"
    condition_threshold {
      filter          = "metric.type = \"pubsub.googleapis.com/subscription/num_undelivered_messages\" AND resource.type = \"pubsub_subscription\" AND resource.labels.subscription_id = one_of(${local.alert_one_of.dlqs})"
      comparison      = "COMPARISON_GT"
      threshold_value = local.t.dlq_messages
      duration        = "0s"
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MAX"
        cross_series_reducer = "REDUCE_MAX"
        group_by_fields      = ["resource.label.subscription_id"]
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    subject   = "[${var.env}] Dead-lettered messages in $${resource.label.subscription_id}"
    mime_type = "text/markdown"
    content   = <<-EOT
      **What it means**: a message failed 5 deliveries and was moved to a dead-letter subscription. Nothing is lost (kept 14 days), but that action never happened (a pixel, a command, a snapshot, an alert).
      1. Inspect: `gcloud pubsub subscriptions pull <sub> --limit 5` (attributes: `correlation_id`, `event_type`).
      2. Logs of that correlation id: why the worker refused it (400: invalid message; 500: a failure).
      3. Fix, then replay (publish the data again on the channel) or clear: `--auto-ack`. The incident closes once the DLQ is empty.
      `monitoring.alert.dlq.sub` means the alerts themselves could not reach Discord: check the `discord-alerts-webhook` secret.
    EOT
  }

  notification_channels = local.alert_channels
  user_labels           = { env = var.env, kind = "application" }
}

# --- Resources: the functions -----------------------------------------------------

resource "google_monitoring_alert_policy" "function_saturation" {
  project      = var.project_id
  display_name = "[${var.env}] Functions: saturation"
  combiner     = "OR"
  severity     = "WARNING"

  conditions {
    display_name = "p99 memory utilization of a function above ${local.t.function_memory_ratio * 100} %"
    condition_threshold {
      filter          = "metric.type = \"run.googleapis.com/container/memory/utilizations\" AND ${local.alert_run}"
      comparison      = "COMPARISON_GT"
      threshold_value = local.t.function_memory_ratio
      duration        = "${local.t.saturation_duration_s}s"
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_DELTA"
        cross_series_reducer = "REDUCE_PERCENTILE_99"
        group_by_fields      = ["resource.label.service_name"]
      }
      trigger {
        count = 1
      }
    }
  }

  conditions {
    display_name = "Requests refused with 429 (max instances reached) above ${local.t.function_throttled} in 5 min"
    condition_threshold {
      filter          = "metric.type = \"run.googleapis.com/request_count\" AND metric.labels.response_code = \"429\" AND ${local.alert_run}"
      comparison      = "COMPARISON_GT"
      threshold_value = local.t.function_throttled
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
        group_by_fields      = ["resource.label.service_name"]
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    subject   = "[${var.env}] Function saturated: $${resource.label.service_name}"
    mime_type = "text/markdown"
    content   = <<-EOT
      **What it means**: a function is at its ceiling: its instances use almost all their memory (an out-of-memory restart is close), or Cloud Run refuses requests with 429 because `max_instances`, the cost ceiling, is reached.
      1. Dashboard, Functions row: instances, max concurrency and 429 of that function.
      2. Memory: raise `memory` of the function (modules/function) or reduce what one request holds (snapshot size).
      3. 429: a burst (brush, load test) is expected to be absorbed by Pub/Sub; raise `max_instances` or `concurrency` only if it lasts.
    EOT
  }

  notification_channels = local.alert_channels
  user_labels           = { env = var.env, kind = "resource" }
}

# --- Resources: the runners cluster (prd, infra/foundation) ------------------------

resource "google_monitoring_alert_policy" "runner_nodes" {
  for_each = local.runner_alerts

  project      = var.project_id
  display_name = "[${var.env}] CI runners: node saturation"
  combiner     = "OR"
  severity     = "WARNING"

  conditions {
    display_name = "CPU of a runner node above ${local.t.runner_node_cpu_ratio * 100} % of allocatable"
    condition_threshold {
      filter          = "metric.type = \"kubernetes.io/node/cpu/allocatable_utilization\" AND ${local.runner_node}"
      comparison      = "COMPARISON_GT"
      threshold_value = local.t.runner_node_cpu_ratio
      duration        = "${local.t.saturation_duration_s}s"
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_MEAN"
        group_by_fields      = ["resource.label.node_name"]
      }
      trigger {
        count = 1
      }
    }
  }

  conditions {
    display_name = "Memory of a runner node above ${local.t.runner_node_memory_ratio * 100} % of allocatable"
    condition_threshold {
      filter          = "metric.type = \"kubernetes.io/node/memory/allocatable_utilization\" AND metric.labels.memory_type = \"non-evictable\" AND ${local.runner_node}"
      comparison      = "COMPARISON_GT"
      threshold_value = local.t.runner_node_memory_ratio
      duration        = "${local.t.saturation_duration_s}s"
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_MAX"
        group_by_fields      = ["resource.label.node_name"]
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    subject   = "[${var.env}] Runner node saturated: $${resource.label.node_name}"
    mime_type = "text/markdown"
    content   = <<-EOT
      **What it means**: a node of the runners cluster has used almost all its allocatable CPU or memory for ${local.t.saturation_duration_s / 60} minutes: jobs slow down, or get OOM-killed (memory).
      1. Cluster dashboard (#72): which runner pods are on that node, which job.
      2. A heavy job (build, Terraform test): give its scale set larger resource requests, so the scheduler spreads them.
      3. Lasting: a larger `runners_machine_type` (infra/foundation).
    EOT
  }

  notification_channels = local.alert_channels
  user_labels           = { env = var.env, kind = "resource" }
}

resource "google_monitoring_alert_policy" "runner_capacity" {
  for_each = local.runner_alerts

  project      = var.project_id
  display_name = "[${var.env}] CI runners: cluster at max nodes"
  combiner     = "OR"
  severity     = "WARNING"

  conditions {
    display_name = "Runner nodes at the ceiling (${var.runners_max_nodes})"
    condition_threshold {
      # One series per node: their count is the size of the cluster.
      filter          = "metric.type = \"kubernetes.io/node/cpu/allocatable_utilization\" AND ${local.runner_node}"
      comparison      = "COMPARISON_GT"
      threshold_value = var.runners_max_nodes - 0.5
      duration        = "${local.t.saturation_duration_s}s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_MEAN"
        cross_series_reducer = "REDUCE_COUNT"
        group_by_fields      = ["resource.label.cluster_name"]
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    subject   = "[${var.env}] Runners cluster at max nodes"
    mime_type = "text/markdown"
    content   = <<-EOT
      **What it means**: the runners cluster has run at its node ceiling (${var.runners_max_nodes}) for ${local.t.saturation_duration_s / 60} minutes: the autoscaler cannot add capacity, new jobs queue.
      1. GitHub, Actions: how many jobs are queued, which workflow floods the runners.
      2. Expected (release, many PRs): let it drain. Lasting: raise `runners_max_nodes` (infra/foundation, cost) or switch a workflow to GitHub-hosted (`scripts/switch-runners.sh`).
    EOT
  }

  notification_channels = local.alert_channels
  user_labels           = { env = var.env, kind = "resource" }
}

# Jobs waiting for a node that cannot come: the cluster autoscaler logs a
# noScaleUp decision when pods stay unschedulable (pool at max, quota, stock-out
# of spot VMs).
resource "google_monitoring_alert_policy" "runner_jobs_pending" {
  for_each = local.runner_alerts

  project      = var.project_id
  display_name = "[${var.env}] CI runners: jobs pending, no node can be added"
  combiner     = "OR"
  severity     = "ERROR"

  conditions {
    display_name = "Cluster autoscaler cannot scale up for pending runner pods"
    condition_matched_log {
      filter = "resource.type = \"k8s_cluster\" AND resource.labels.cluster_name = \"${each.key}\" AND log_id(\"container.googleapis.com/cluster-autoscaler-visibility\") AND jsonPayload.noDecisionStatus.noScaleUp:*"
    }
  }

  alert_strategy {
    auto_close = "1800s"
    notification_rate_limit {
      period = "1800s"
    }
  }

  documentation {
    subject   = "[${var.env}] Runner jobs pending: the cluster cannot scale up"
    mime_type = "text/markdown"
    content   = <<-EOT
      **What it means**: runner pods are pending and the cluster autoscaler decided it cannot add a node (`noScaleUp`): node pool at max, project quota, or no spot capacity in the zone. CI jobs wait in the queue.
      1. Logs Explorer, `log_id("container.googleapis.com/cluster-autoscaler-visibility")`: the `reason.messageId` of the decision.
      2. `max node group size reached`: see the "cluster at max nodes" alert. Spot stock-out: wait, or `runners_spot = false`.
      3. Urgent: `scripts/switch-runners.sh` sends the jobs to GitHub-hosted runners.
    EOT
  }

  notification_channels = local.alert_channels
  user_labels           = { env = var.env, kind = "resource" }
}

output "alert_policies" {
  value = merge(
    {
      function_errors     = google_monitoring_alert_policy.function_errors.name
      proxy_latency       = google_monitoring_alert_policy.proxy_latency.name
      queue_backlog       = google_monitoring_alert_policy.queue_backlog.name
      dlq                 = google_monitoring_alert_policy.dlq.name
      function_saturation = google_monitoring_alert_policy.function_saturation.name
    },
    { for k, p in google_monitoring_alert_policy.runner_nodes : "runner_nodes" => p.name },
    { for k, p in google_monitoring_alert_policy.runner_capacity : "runner_capacity" => p.name },
    { for k, p in google_monitoring_alert_policy.runner_jobs_pending : "runner_jobs_pending" => p.name },
  )
  description = "Resource names of the alert policies"
}
