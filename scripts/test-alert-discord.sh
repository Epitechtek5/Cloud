#!/usr/bin/env bash
# Checks the alert path from Pub/Sub to Discord (#75) without waiting for a
# real incident: publishes a fake incident (schema 1.2, the one Cloud
# Monitoring uses) on monitoring.alert. The alert notifier posts it to the
# team's Discord channel within seconds; its log line "alert posted to Discord"
# confirms it. `--resolved` sends the closing message of the same incident.
#
# Usage: scripts/test-alert-discord.sh <project_id> [--resolved]
set -euo pipefail

project="${1:?usage: $0 <project_id> [--resolved]}"
state="open"
[ "${2:-}" = "--resolved" ] && state="closed"
now="$(date +%s)"
ended="null"
[ "$state" = "closed" ] && ended="$now"

incident="$(jq -cn --arg project "$project" --arg state "$state" --argjson now "$now" --argjson ended "$ended" '{
  version: "1.2",
  incident: {
    incident_id: "test-alert-discord",
    scoping_project_id: $project,
    url: ("https://console.cloud.google.com/monitoring/alerting?project=" + $project),
    started_at: ($now - 60),
    ended_at: $ended,
    state: $state,
    summary: "Test notification sent by scripts/test-alert-discord.sh: the alert path works.",
    policy_name: "Test: alert path to Discord",
    condition_name: "Manual test",
    resource_display_name: "monitoring.alert",
    observed_value: "1",
    threshold_value: "0",
    severity: "Warning",
    documentation: { content: "Nothing to do: this is a test.", mime_type: "text/markdown" }
  }
}')"

gcloud --project "$project" --quiet pubsub topics publish monitoring.alert --message="$incident"
echo "published a test incident ($state) on monitoring.alert"
echo "notifier logs: resource.labels.service_name=\"alert-notifier\" jsonPayload.policy=\"Test: alert path to Discord\""
