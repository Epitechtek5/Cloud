# Cluster and runners dashboard (#72): what the self-hosted CI fleet does, and
# the node autoscaling that follows it (subject 04, C08 §2, §4, §9).
#
# Read top to bottom, a burst of CI jobs is:
#   jobs pending -> runner pods pending -> autoscaler scale-up -> nodes +1
#   -> runner pods running -> jobs done -> nodes idle -> scale-down -> nodes -1
#
# Sources (choice justified in docs/observability.md):
#   - GKE system metrics (kubernetes.io/*, compute.googleapis.com/*): nodes,
#     CPU/RAM, pods, requests. Collected by GKE, nothing to deploy.
#   - ARC metrics (gha_*), scraped by Google Managed Service for Prometheus
#     (PodMonitoring, k8s/runners/arc-metrics), queried here with PromQL.
#   - Cluster autoscaler visibility logs, counted by two log-based metrics and
#     shown raw in a logs panel, with the runner and ARC logs.

locals {
  cluster = "resource.labels.cluster_name = \"${var.cluster_name}\""
  node    = "resource.type = \"k8s_node\" AND ${local.cluster}"
  pod     = "resource.type = \"k8s_container\" AND ${local.cluster}"
  # GKE labels each node VM with its cluster and node pool.
  vm = "resource.type = \"gce_instance\" AND metadata.user_labels.\"goog-k8s-cluster-name\" = \"${var.cluster_name}\""
  # Label added by Google Managed Prometheus to every scraped series.
  prom = "cluster=\"${var.cluster_name}\""

  autoscaler_log = "logName = \"projects/${var.project_id}/logs/container.googleapis.com%2Fcluster-autoscaler-visibility\" AND ${local.cluster}"

  # One chart = one or more series. A series is either PromQL ({ promql, legend })
  # or a Monitoring filter ({ filter, aligner, reducer, group_by, legend }).
  # `legend` may be empty (default legend), `plot` defaults to LINE.
  charts = [
    # --- Runners (ARC) -----------------------------------------------------------
    {
      # assigned = jobs GitHub handed to the scale set; those not running yet are
      # waiting for a runner pod (and maybe for a node).
      title = "Runners · jobs running and pending per scale set", y = "jobs", series = [
        { promql = "sum by (name) (gha_running_jobs{${local.prom}})", legend = "running $${metric.labels.name}" },
        { promql = "sum by (name) (gha_assigned_jobs{${local.prom}}) - sum by (name) (gha_running_jobs{${local.prom}})", legend = "pending $${metric.labels.name}" },
      ]
    },
    {
      # Pending runner pods with a full node pool are what triggers a scale-up.
      title = "Runners · runner pods wanted, pending and running", y = "pods", series = [
        { promql = "sum by (name) (gha_desired_runners{${local.prom}})", legend = "desired $${metric.labels.name}" },
        { promql = "sum by (name) (gha_controller_pending_ephemeral_runners{${local.prom}})", legend = "pending $${metric.labels.name}" },
        { promql = "sum by (name) (gha_controller_running_ephemeral_runners{${local.prom}})", legend = "running $${metric.labels.name}" },
      ]
    },
    # --- Nodes and autoscaler ----------------------------------------------------
    {
      title = "Nodes · count per node pool", y = "nodes", thresholds = [
        for pool, max in var.node_pool_ceilings : { value = max, label = "${pool} ceiling", targetAxis = "Y1" }
      ],
      series = [
        { filter = "metric.type = \"compute.googleapis.com/instance/cpu/utilization\" AND ${local.vm}", aligner = "ALIGN_MEAN", reducer = "REDUCE_COUNT", group_by = ["metadata.user_labels.\"goog-k8s-node-pool-name\""], legend = "" },
        { filter = "metric.type = \"kubernetes.io/node/cpu/allocatable_cores\" AND ${local.node}", aligner = "ALIGN_MEAN", reducer = "REDUCE_COUNT", group_by = [], legend = "all nodes (Kubernetes)" },
      ]
    },
    {
      title = "Cluster autoscaler · scale-up and scale-down decisions", y = "decisions/min", series = [
        { filter = "metric.type = \"logging.googleapis.com/user/${var.log_metrics.scale_ups}\" AND resource.type = \"k8s_cluster\" AND ${local.cluster}", aligner = "ALIGN_DELTA", reducer = "REDUCE_SUM", group_by = [], legend = "scale-up", plot = "STACKED_BAR" },
        { filter = "metric.type = \"logging.googleapis.com/user/${var.log_metrics.scale_downs}\" AND resource.type = \"k8s_cluster\" AND ${local.cluster}", aligner = "ALIGN_DELTA", reducer = "REDUCE_SUM", group_by = [], legend = "scale-down", plot = "STACKED_BAR" },
      ]
    },
    {
      title = "Nodes · CPU usage per node (share of allocatable)", y = "ratio", series = [
        { filter = "metric.type = \"kubernetes.io/node/cpu/allocatable_utilization\" AND ${local.node}", aligner = "ALIGN_MEAN", reducer = "REDUCE_MEAN", group_by = ["resource.label.node_name"], legend = "$${resource.labels.node_name}" },
      ]
    },
    {
      title = "Nodes · memory usage per node (share of allocatable)", y = "ratio", series = [
        { filter = "metric.type = \"kubernetes.io/node/memory/allocatable_utilization\" AND metric.labels.memory_type = \"non-evictable\" AND ${local.node}", aligner = "ALIGN_MEAN", reducer = "REDUCE_SUM", group_by = ["resource.label.node_name"], legend = "$${resource.labels.node_name}" },
      ]
    },
    # --- Pods ------------------------------------------------------------------
    {
      # One uptime series per container: count the pods, then the pods per namespace.
      title = "Pods · count per namespace", y = "pods", series = [
        { promql = "count by (namespace_name) (count by (namespace_name, pod_name) (kubernetes_io:container_uptime{monitored_resource=\"k8s_container\", cluster_name=\"${var.cluster_name}\"}))", legend = "$${metric.labels.namespace_name}" },
      ]
    },
    {
      # The autoscaler adds a node when pods do not fit the CPU/RAM requests,
      # not when the CPU is busy: requests reaching allocatable mean a scale-up.
      title = "Cluster · CPU requested per namespace vs allocatable", y = "cores", series = [
        { filter = "metric.type = \"kubernetes.io/container/cpu/request_cores\" AND ${local.pod}", aligner = "ALIGN_MEAN", reducer = "REDUCE_SUM", group_by = ["resource.label.namespace_name"], legend = "requested $${resource.labels.namespace_name}", plot = "STACKED_AREA" },
        { filter = "metric.type = \"kubernetes.io/node/cpu/allocatable_cores\" AND ${local.node}", aligner = "ALIGN_MEAN", reducer = "REDUCE_SUM", group_by = [], legend = "allocatable (all nodes)" },
      ]
    },
    {
      title = "Runners · busy and idle runners", y = "runners", series = [
        { promql = "sum by (name) (gha_busy_runners{${local.prom}})", legend = "busy $${metric.labels.name}" },
        { promql = "sum by (name) (gha_idle_runners{${local.prom}})", legend = "idle $${metric.labels.name}" },
      ]
    },
    {
      title = "Runners · jobs completed per minute by result", y = "jobs/min", series = [
        { promql = "sum by (job_result) (rate(gha_completed_jobs_total{${local.prom}}[5m])) * 60", legend = "$${metric.labels.job_result}" },
      ]
    },
  ]

  chart_widgets = [
    for c in local.charts : {
      title = c.title
      xyChart = merge(
        {
          chartOptions = { mode = "COLOR" }
          yAxis        = { label = c.y, scale = "LINEAR" }
          dataSets = [
            for s in c.series : merge(
              { plotType = try(s.plot, "LINE"), targetAxis = "Y1", minAlignmentPeriod = "60s" },
              try(s.legend, "") != "" ? { legendTemplate = s.legend } : {},
              {
                timeSeriesQuery = merge(
                  can(s.promql) ? { prometheusQuery = try(s.promql, "") } : {},
                  can(s.promql) ? {} : {
                    timeSeriesFilter = {
                      filter = try(s.filter, "")
                      aggregation = {
                        alignmentPeriod    = "60s"
                        perSeriesAligner   = try(s.aligner, "")
                        crossSeriesReducer = try(s.reducer, "")
                        groupByFields      = try(s.group_by, [])
                      }
                    }
                  },
                )
              },
            )
          ]
        },
        length(try(c.thresholds, [])) > 0 ? { thresholds = c.thresholds } : {},
      )
    }
  ]

  # Searchable activity (C04 §4.4), full width at the bottom.
  logs = [
    {
      title  = "Cluster autoscaler · decisions (scale-up, scale-down, no scale-up)"
      filter = local.autoscaler_log
    },
    {
      # The runner prints one line when it takes a job and one when the job ends.
      title  = "Runner pods · jobs started and completed"
      filter = "${local.pod} AND resource.labels.namespace_name = \"${var.runners_namespace}\" AND resource.labels.container_name = \"runner\" AND textPayload =~ \"Running job|completed with result\""
    },
    {
      title  = "ARC · controller and listener logs (warnings and errors)"
      filter = "${local.pod} AND resource.labels.namespace_name = \"${var.arc_namespace}\" AND severity >= WARNING"
    },
  ]

  log_widgets = [
    for l in local.logs : {
      title     = l.title
      logsPanel = { filter = l.filter, resourceNames = ["projects/${var.project_id}"] }
    }
  ]

  intro = {
    title = "How to read this dashboard"
    text = {
      format  = "MARKDOWN"
      content = "Self-hosted CI runners on **${var.cluster_name}**. A burst of N parallel jobs reads top to bottom: **jobs pending**, then **runner pods pending** (they do not fit the nodes), a **scale-up** decision, the **node count** rising, the runner pods **running**; once the jobs end the runner pods go away and, after about 10 idle minutes, a **scale-down** brings the node count back. The threshold lines on the node count are the node pool ceilings (cost cap). Demo, PromQL and log queries: `docs/observability.md`."
    }
  }

  chart_rows = ceil(length(local.chart_widgets) / 2)

  # 12-column mosaic: the intro, two charts per row, then one logs panel per row.
  tiles = concat(
    [{ xPos = 0, yPos = 0, width = 12, height = 2, widget = local.intro }],
    [for i, w in local.chart_widgets : { xPos = (i % 2) * 6, yPos = 2 + floor(i / 2) * 4, width = 6, height = 4, widget = w }],
    [for i, w in local.log_widgets : { xPos = 0, yPos = 2 + local.chart_rows * 4 + i * 5, width = 12, height = 5, widget = w }],
  )
}

resource "google_monitoring_dashboard" "this" {
  project = var.project_id
  dashboard_json = jsonencode({
    displayName  = "CI runners · cluster and node autoscaling (${var.cluster_name})"
    mosaicLayout = { columns = 12, tiles = local.tiles }
    labels       = { runners = "" }
  })
}
