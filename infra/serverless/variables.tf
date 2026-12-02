variable "project_id" {
  type        = string
  description = "GCP project id (the id, not the display name)"
}

variable "region" {
  type        = string
  description = "Region of the functions, buckets and repositories"
}

variable "env" {
  type        = string
  description = "Environment name, used in labels and resource names"

  validation {
    condition     = contains(["dev", "prd"], var.env)
    error_message = "env must be dev or prd."
  }
}

variable "app_artifact_dir" {
  type        = string
  default     = ""
  description = "Directory of the pipeline build artifact (functions.zip, frontend/). Set by deploy-env.yml through TF_VAR_app_artifact_dir. When empty or without functions.zip (PR plans, destroy), the zip is built from app/functions/src"
}

variable "functions_runtime" {
  type        = string
  default     = "nodejs22"
  description = "Runtime of every function (matches the Node version of the pipeline build)"
}

# Frontend (#70): the domain, and the values of the generated /config.json (all public).
variable "frontend_domain" {
  type        = string
  default     = null
  description = "Domain of the front, with a DNS A record to the frontend_ip output. Null: <ip-with-dashes>.sslip.io, derived from the load balancer IP"
}

variable "api_base_url" {
  type        = string
  default     = ""
  description = "apiBase of config.json. Empty: the URL of the API Gateway (gateway.tf). Set it only to put something else in front of the gateway (a same-origin path, a custom domain)"

  validation {
    condition     = var.api_base_url == "" || can(regex("^(https://[^/?#\\s]+(/[^?#\\s]*)?|/[^/?#\\s][^?#\\s]*)$", var.api_base_url))
    error_message = "api_base_url must be an https URL or a same-origin path (/api), without query or fragment."
  }
}

variable "firebase_api_key" {
  type        = string
  default     = ""
  description = "Firebase Web API key of this project (a public identifier, not a secret). Empty until the Firebase web app exists"
}

variable "deploy_service_account" {
  type        = string
  default     = null
  description = "Email of the deploy service account of the pipeline (reads the bot token to register the slash commands). Defaults to gha-deploy@<project_id>, created by scripts/bootstrap-wif.sh"
}

variable "discord_proxy_enabled" {
  type        = bool
  default     = false
  description = "Deploy the discord-proxy function. Set to true only once the discord-public-key secret has a version in this environment: a revision cannot start on a secret without one"
}

variable "discord_proxy_min_instances" {
  type        = number
  default     = 0
  description = "Instances of discord-proxy kept warm. A cold start (4 to 7 s) is past the 3 s Discord waits for an answer: 1 on prd, 0 elsewhere (cost)"

  validation {
    condition     = var.discord_proxy_min_instances >= 0 && floor(var.discord_proxy_min_instances) == var.discord_proxy_min_instances
    error_message = "discord_proxy_min_instances must be a non-negative integer."
  }
}

variable "draw_worker_min_instances" {
  type        = number
  default     = 0
  description = "Instances of draw-worker kept warm. The first batches of a stroke after a pause reach a cold worker and are applied 4 to 22 s late, past the 15 s the front waits for their echo: 1 on dev and prd"

  validation {
    condition     = var.draw_worker_min_instances >= 0 && floor(var.draw_worker_min_instances) == var.draw_worker_min_instances
    error_message = "draw_worker_min_instances must be a non-negative integer."
  }
}
