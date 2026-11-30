# Observability of the runners cluster (#72): Prometheus scraping of the ARC
# controller and listeners, log-based metrics of the cluster autoscaler, and
# the cluster dashboard (modules/cluster_dashboard), deployed by the pipeline
# with the cluster. Only where the cluster exists (prd). Choice, reading guide
# and demo: docs/observability.md.
#
# Google Managed Service for Prometheus is turned on in gke.tf
# (monitoring_config.managed_prometheus); the ARC metrics endpoints are turned
# on in k8s/runners/controller-values.yaml.

locals {
  autoscaler_log = var.runners_enabled ? join(" AND ", [
    "logName = \"projects/${var.project_id}/logs/container.googleapis.com%2Fcluster-autoscaler-visibility\"",
    "resource.type = \"k8s_cluster\"",
    "resource.labels.cluster_name = \"${var.runners_cluster_name}\"",
  ]) : ""
}

# PodMonitoring of the arc-systems namespace, from a local chart for the same
# reason as the GitHub App secret (runners_secrets.tf): kubernetes_manifest
# would need the PodMonitoring CRD at plan time, and GKE only installs it once
# managed Prometheus is enabled on the cluster.
resource "helm_release" "arc_metrics" {
  count = var.runners_enabled ? 1 : 0

  name      = "arc-metrics"
  namespace = kubernetes_namespace_v1.runners[local.arc_namespace].metadata[0].name
  chart     = "${local.runners_values}/arc-metrics"

  # The cluster update that installs the managed Prometheus CRDs must be done,
  # and the controller (which exposes the metrics) installed.
  depends_on = [
    google_container_cluster.runners,
    helm_release.arc_controller,
  ]
}

# One point per scale-up decision of the cluster autoscaler (a node pool is
# asked for more nodes because pods do not fit), and per scale-down decision
# (an underused node is drained and removed).
resource "google_logging_metric" "autoscaler_scale_ups" {
  count = var.runners_enabled ? 1 : 0

  project     = var.project_id
  name        = "gke_autoscaler_scale_ups"
  description = "Scale-up decisions of the cluster autoscaler of ${var.runners_cluster_name}"
  filter      = "${local.autoscaler_log} AND jsonPayload.decision.scaleUp:*"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_logging_metric" "autoscaler_scale_downs" {
  count = var.runners_enabled ? 1 : 0

  project     = var.project_id
  name        = "gke_autoscaler_scale_downs"
  description = "Scale-down decisions of the cluster autoscaler of ${var.runners_cluster_name}"
  filter      = "${local.autoscaler_log} AND jsonPayload.decision.scaleDown:*"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

module "cluster_dashboard" {
  source = "./modules/cluster_dashboard"
  count  = var.runners_enabled ? 1 : 0

  project_id        = var.project_id
  cluster_name      = google_container_cluster.runners[0].name
  runners_namespace = local.runners_namespace
  arc_namespace     = local.arc_namespace
  node_pool_ceilings = {
    (google_container_node_pool.runners[0].name)         = var.runners_max_nodes
    (google_container_node_pool.runners_trusted[0].name) = var.runners_trusted_max_nodes
  }
  log_metrics = {
    scale_ups   = google_logging_metric.autoscaler_scale_ups[0].name
    scale_downs = google_logging_metric.autoscaler_scale_downs[0].name
  }
}
