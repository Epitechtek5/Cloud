project_id = "sage-inquiry-512409-h3" # display name: huiledecloud-cloudnative-dev
region     = "europe-west1"
env        = "dev"

# auth-discord (#67): needs a version of discord-oauth-client-secret (added by
# hand, see README.md "Secrets"), because a function cannot start on an empty
# secret. The redirect URIs are the dev front (output app_url, derived from the
# load balancer IP, reserved by infra/access so a destroy keeps it) and the
# local front.
discord_client_id = "1562814087900037260"
auth_discord_redirect_uris = [
  "https://136-68-161-49.sslip.io/",
  "http://localhost:5173/",
]

# Firebase sign-in (#145): the front opens its Firestore listeners after
# signInWithCustomToken. The Firebase project and Authentication are enabled by
# hand, once per project (README.md "Firebase sign-in"). The key is a public
# identifier (it ends up in config.json), restricted to identitytoolkit and securetoken.
auth_discord_firebase_custom_token = true
firebase_api_key                   = "AIzaSyD14dgecoCySkrf8CdW0mqLB6LdTw51Lnc"

# discord-proxy (#62, #157): discord-public-key has a version on dev (the public
# key of the dev application, 1562814087900037260).
discord_proxy_enabled = true
# One warm draw-worker: a cold one applies the first batches of a stroke past the
# 15 s the front waits for their echo.
draw_worker_min_instances = 1

# Command worker (#64, #157): who may run /admin and /snapshot. Empty: nobody
# (the worker fails closed). Role id of the canvas admin role in the dev guild
# 1562767359822004274 (Server Settings > Roles > Copy Role ID) and/or user ids.
discord_admin_role_ids = ["1563178188278866074"]

# Alerting (#75): low thresholds on dev, so that each alert can be triggered on
# purpose (docs/observability.md, "Alerting"). Every other threshold keeps the
# default of variable "alert_thresholds" (alerting.tf). Emails: TF_VAR_alert_emails.
alert_thresholds = {
  function_errors        = 3
  queue_oldest_unacked_s = 120
  function_throttled     = 1
  saturation_duration_s  = 300
}
