# Plan-level checks of the cluster and runners dashboard, with a mocked provider.
# Run: terraform -chdir=infra/foundation/modules/cluster_dashboard init -backend=false && terraform -chdir=... test
mock_provider "google" {}

variables {
  project_id         = "demo-project"
  cluster_name       = "demo-runners"
  runners_namespace  = "arc-runners"
  arc_namespace      = "arc-systems"
  node_pool_ceilings = { "runners" = 3, "runners-trusted" = 1 }
  log_metrics = {
    scale_ups   = "gke_autoscaler_scale_ups"
    scale_downs = "gke_autoscaler_scale_downs"
  }
}

run "covers_runners_nodes_pods_and_autoscaler" {
  command = plan

  assert {
    condition = alltrue([for prefix in ["Runners", "Nodes", "Cluster autoscaler", "Pods", "Cluster ·"] :
    anytrue([for t in output.charts : startswith(t, prefix)])])
    error_message = "Runners, nodes, pods and the autoscaler each need their charts."
  }

  # What the issue (#72) asks for: node count, CPU/RAM per node, pods per
  # namespace, runner jobs running/pending, autoscaler scale-up/down.
  assert {
    condition = alltrue([for m in ["gha_running_jobs", "gha_assigned_jobs", "gha_controller_pending_ephemeral_runners",
      "gha_controller_running_ephemeral_runners", "gha_busy_runners", "gha_idle_runners",
      "kubernetes.io/node/cpu/allocatable_utilization", "kubernetes.io/node/memory/allocatable_utilization",
      "goog-k8s-node-pool-name", "kubernetes_io:container_uptime", "count by (namespace_name)",
      "logging.googleapis.com/user/gke_autoscaler_scale_ups", "logging.googleapis.com/user/gke_autoscaler_scale_downs"] :
    strcontains(google_monitoring_dashboard.this.dashboard_json, m)])
    error_message = "A metric required by the issue (#72) is missing."
  }

  # Every query stays on this cluster: PromQL by the GMP `cluster` label, the
  # filters by cluster_name or the VM cluster label.
  assert {
    condition = alltrue(flatten([for t in jsondecode(google_monitoring_dashboard.this.dashboard_json).mosaicLayout.tiles : [
      for d in try(t.widget.xyChart.dataSets, []) :
      strcontains(try(d.timeSeriesQuery.prometheusQuery, d.timeSeriesQuery.timeSeriesFilter.filter), "demo-runners")
    ]]))
    error_message = "A chart is not scoped to the runners cluster."
  }

  assert {
    condition = alltrue([for pool in ["runners ceiling", "runners-trusted ceiling"] :
    strcontains(google_monitoring_dashboard.this.dashboard_json, pool)])
    error_message = "The node count chart must show the ceiling of each node pool."
  }

  assert {
    condition     = length([for t in jsondecode(google_monitoring_dashboard.this.dashboard_json).mosaicLayout.tiles : t if can(t.widget.logsPanel)]) == 3
    error_message = "Autoscaler decisions, runner jobs and ARC logs each need a logs panel."
  }

  assert {
    condition     = strcontains(google_monitoring_dashboard.this.dashboard_json, "container.googleapis.com%2Fcluster-autoscaler-visibility")
    error_message = "The autoscaler logs panel must read the visibility log."
  }

  assert {
    condition     = jsondecode(google_monitoring_dashboard.this.dashboard_json).displayName == "CI runners · cluster and node autoscaling (demo-runners)"
    error_message = "The title names the cluster."
  }
}

run "tiles_do_not_overlap" {
  command = plan

  # Tiles never share a cell: each one covers [x, x+w) x [y, y+h).
  assert {
    condition = length(flatten([for t in jsondecode(google_monitoring_dashboard.this.dashboard_json).mosaicLayout.tiles : [
      for x in range(t.xPos, t.xPos + t.width) : [for y in range(t.yPos, t.yPos + t.height) : "${x},${y}"]
      ]])) == length(distinct(flatten([for t in jsondecode(google_monitoring_dashboard.this.dashboard_json).mosaicLayout.tiles : [
        for x in range(t.xPos, t.xPos + t.width) : [for y in range(t.yPos, t.yPos + t.height) : "${x},${y}"]
    ]])))
    error_message = "Two tiles overlap."
  }
}
