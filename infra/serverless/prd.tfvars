project_id = "huiledecloud-cloudnative-prd"
region     = "europe-west9"
env        = "prd"

# discord_client_id: id of the prd Discord application, once it exists.

# Command worker (#64): who may run /admin and /snapshot (empty: nobody).
# discord_admin_role_ids = ["<role id>"]
# discord_admin_user_ids = ["<user id>"]

# Alerting (#75): production thresholds (defaults of alerting.tf, written here
# so that they are reviewed with the environment). Emails: TF_VAR_alert_emails.
alert_thresholds = {
  function_errors        = 10
  proxy_latency_p95_ms   = 2000
  queue_oldest_unacked_s = 300
  dlq_messages           = 0
  function_memory_ratio  = 0.85
  function_throttled     = 20
  saturation_duration_s  = 600
}

# The runners cluster lives in this project (infra/foundation, prd.tfvars):
# its node ceiling is runners_max_nodes (3) + runners_trusted_max_nodes (1).
runners_cluster_name = "huiledecloud-prd-runners"
runners_max_nodes    = 4
