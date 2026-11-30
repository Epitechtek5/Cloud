# The channels of the platform (subject 3.1, C06 §3.3, C07 §1.2) and their
# retention / retry settings. `snapshot.ready` is published by Cloud Storage
# itself (object finalized in the snapshots bucket, storage notification in
# snapshots.tf), not by one of our functions, and `monitoring.alert` by Cloud
# Monitoring (alert notifications, alerting.tf).
# Values are documented in docs/pubsub.md.
locals {
  catalog = {
    # Admin/Discord commands forwarded by the Discord proxy: short handlers.
    "discord.command" = {
      ack_deadline_seconds  = 60
      max_delivery_attempts = 5
    }
    # Pixel batches written to Firestore by the draw worker.
    "pixel.draw" = {
      ack_deadline_seconds  = 30
      max_delivery_attempts = 5
    }
    # Processed pixels fanned out to the real-time channel.
    "pixel.processed" = {
      ack_deadline_seconds  = 30
      max_delivery_attempts = 5
    }
    # Snapshot rendering and upload to GCS: slower, fewer retries.
    "snapshot.requested" = {
      ack_deadline_seconds  = 300
      max_delivery_attempts = 5
    }
    # New snapshot object: the notifier signs a URL and posts it (short).
    "snapshot.ready" = {
      ack_deadline_seconds  = 60
      max_delivery_attempts = 5
    }
    # Incidents of the alert policies (#75), published by Cloud Monitoring's
    # service agent: the alert notifier posts them to Discord.
    "monitoring.alert" = {
      ack_deadline_seconds  = 30
      max_delivery_attempts = 5
    }
  }

  channels = {
    for name, c in local.catalog : name => {
      message_retention_duration = "604800s"  # 7 days: time to process, replay, debug
      dlq_retention_duration     = "1209600s" # 14 days: time to investigate
      publishers                 = lookup(var.publishers, name, [])
      ack_deadline_seconds       = c.ack_deadline_seconds
      max_delivery_attempts      = c.max_delivery_attempts
      minimum_backoff            = "10s"
      maximum_backoff            = "600s"
      push                       = lookup(var.push, name, null)
    }
  }
}
