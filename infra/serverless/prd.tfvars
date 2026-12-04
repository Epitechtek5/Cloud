project_id = "huiledecloud-cloudnative-prd"
region     = "europe-west9"
env        = "prd"

# One Discord application for dev and prd (#161): same client id, same guild
# (1562767359822004274). It has a single Interactions Endpoint URL, so the
# slash commands reach one environment at a time: prd for the defense.
# auth-discord and discord-proxy need a version of discord-oauth-client-secret
# and discord-public-key (added by hand, infra/access keeps them on a destroy).
discord_client_id = "1562814087900037260"
auth_discord_redirect_uris = [
  "https://136-82-217-178.sslip.io/",
]
discord_proxy_enabled = true
# One warm proxy: a cold start is past the 3 s Discord waits (#171).
discord_proxy_min_instances = 1
# One warm draw-worker: a cold one applies the first batches of a stroke past the
# 15 s the front waits for their echo.
draw_worker_min_instances = 1

# Firebase sign-in (#145, #161): Firebase and Authentication enabled by hand on
# the prd project (README.md "Firebase sign-in"). The key is a public
# identifier (it ends up in config.json), restricted to identitytoolkit and securetoken.
auth_discord_firebase_custom_token = true
firebase_api_key                   = "AIzaSyDcZju3WAcM7eN0fBMl3Fg2wPq-ikXZ8h0"

# Command worker (#64): who may run /admin and /snapshot (empty: nobody).
# Role "Orga" of the guild.
discord_admin_role_ids = ["1563178188278866074"]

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
