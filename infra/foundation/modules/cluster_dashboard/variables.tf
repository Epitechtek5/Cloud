variable "project_id" {
  type        = string
  description = "GCP project of the runners cluster and of the dashboard"
}

variable "cluster_name" {
  type        = string
  description = "Name of the GKE cluster of the self-hosted runners"
}

variable "runners_namespace" {
  type        = string
  description = "Namespace of the ephemeral runner pods (arc-runners)"
}

variable "arc_namespace" {
  type        = string
  description = "Namespace of the ARC controller and listeners (arc-systems)"
}

variable "node_pool_ceilings" {
  type        = map(number)
  description = "Node pool name => max_node_count, drawn as a threshold on the node count chart"
}

variable "log_metrics" {
  type = object({
    scale_ups   = string
    scale_downs = string
  })
  description = "Names of the log-based metrics counting the cluster autoscaler decisions (monitoring.tf of the stack)"
}
