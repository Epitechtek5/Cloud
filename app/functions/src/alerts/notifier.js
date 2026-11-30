// Alert notifier (#75): Cloud Monitoring has no Discord channel, so the alert
// policies notify a Pub/Sub channel (monitoring.alert, with retry and DLQ like
// every channel) and this function turns each incident into a Discord message,
// posted through an incoming webhook of the team channel. Subject 04, C08 §7.
//
// The webhook URL is a credential (anyone holding it can post): it lives in
// Secret Manager (discord-alerts-webhook) and is never logged.
import { createLogger } from "../lib/logger.js";
import { flushSpans, SpanKind, tracingReady, withSpan } from "../lib/trace.js";

export const FUNCTION_NAME = "alert-notifier";

// Discord embed limits (https://discord.com/developers/docs/resources/message#embed-object-embed-limits).
const LIMITS = { title: 256, description: 4096, field: 1024, footer: 2048 };

const COLORS = {
  resolved: 0x2ecc71,
  critical: 0xe74c3c,
  error: 0xe67e22,
  warning: 0xf1c40f,
  none: 0x95a5a6,
};

export class AlertWebhookError extends Error {
  constructor(status) {
    super(`Discord webhook answered ${status}`);
    this.name = "AlertWebhookError";
    this.status = status;
  }
}

function clip(text, max) {
  const s = String(text ?? "").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** The incident of a Cloud Monitoring Pub/Sub notification (schema 1.2), or an error. */
export function decodeIncident(body) {
  const message = body?.message;
  if (!message || typeof message.data !== "string") return { error: "not a Pub/Sub push body" };
  let notification;
  try {
    notification = JSON.parse(Buffer.from(message.data, "base64").toString("utf8"));
  } catch {
    return { error: "message data is not JSON" };
  }
  const incident = notification?.incident;
  if (!incident || typeof incident !== "object") return { error: "no incident in the notification" };
  if (typeof incident.policy_name !== "string" || incident.policy_name === "") return { error: "incident without a policy name" };
  return { incident, version: notification.version };
}

function severityOf(incident) {
  const s = String(incident.severity ?? "").toLowerCase();
  return ["critical", "error", "warning"].includes(s) ? s : "none";
}

function timestamp(epochSeconds) {
  const n = Number(epochSeconds);
  return Number.isFinite(n) && n > 0 ? `<t:${Math.floor(n)}:f>` : undefined;
}

function value(v) {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return Number.isInteger(n) ? String(n) : n.toPrecision(4).replace(/\.?0+$/, "");
}

/**
 * Discord webhook payload of an incident: one embed, red/orange/yellow while
 * open (by severity), green once closed, with the runbook of the policy
 * (its documentation) and a link to the incident.
 */
export function formatAlert(incident, { env } = {}) {
  const closed = String(incident.state).toLowerCase() === "closed";
  const severity = severityOf(incident);
  const icon = closed ? "✅" : { critical: "🔴", error: "🟠", warning: "🟡", none: "⚪" }[severity];
  const status = closed ? "RESOLVED" : "FIRING";

  const fields = [
    ["Condition", incident.condition_name],
    ["Resource", incident.resource_display_name ?? incident.resource_name],
    ["Observed", value(incident.observed_value)],
    ["Threshold", value(incident.threshold_value)],
    ["Started", timestamp(incident.started_at)],
    ["Ended", closed ? timestamp(incident.ended_at) : undefined],
  ]
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
    .map(([name, v]) => ({ name, value: clip(v, LIMITS.field), inline: true }));

  const runbook = incident.documentation?.content;
  const description = [clip(incident.summary, 1500), runbook && !closed ? `**First actions**\n${clip(runbook, 2400)}` : undefined]
    .filter(Boolean)
    .join("\n\n");

  const embed = {
    title: clip(`${icon} ${status} · ${incident.policy_name}`, LIMITS.title),
    description: clip(description, LIMITS.description),
    color: closed ? COLORS.resolved : COLORS[severity],
    fields,
    footer: { text: clip([env, severity === "none" ? undefined : severity, incident.incident_id].filter(Boolean).join(" · "), LIMITS.footer) },
  };
  if (typeof incident.url === "string" && incident.url.startsWith("https://")) embed.url = incident.url;

  return {
    username: env ? `Pixel canvas alerts (${env})` : "Pixel canvas alerts",
    embeds: [embed],
    // An alert never pings anyone: a label or a summary could contain @everyone.
    allowed_mentions: { parse: [] },
  };
}

/**
 * Posts to a Discord incoming webhook. The URL is a credential: it is never
 * logged nor recorded in a span.
 *
 * @param {object} [options]
 * @param {typeof fetch} [options.fetch]
 * @param {number} [options.timeoutMs]
 */
export function createWebhookPoster({ fetch: fetchFn = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  return async function post(url, payload) {
    return withSpan("discord POST alert webhook", { kind: SpanKind.CLIENT, attributes: { "http.request.method": "POST", "server.address": "discord.com" } }, async (span) => {
      let res;
      try {
        res = await fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new AlertWebhookError(0);
      }
      span.setAttribute("http.response.status_code", res.status);
      if (!res.ok) throw new AlertWebhookError(res.status);
    });
  };
}

/**
 * @param {object} deps
 * @param {() => Promise<string>} deps.getWebhookUrl  the Discord webhook URL (Secret Manager)
 * @param {(url: string, payload: object) => Promise<void>} deps.post
 * @param {string} [deps.env]  dev or prd, shown in every message
 * @param {object} [deps.logger]
 */
export function createAlertNotifier({ getWebhookUrl, post, env, logger }) {
  const log = logger ?? createLogger({ function: FUNCTION_NAME });
  return async function alertNotifier(req, res) {
    if (req.method !== "POST") return res.status(405).set("Allow", "POST").send("method not allowed");

    const decoded = decodeIncident(req.body);
    if (decoded.error) {
      // Retried, then dead-lettered: kept 14 days in monitoring.alert.dlq.sub.
      log.error("rejected an invalid alert notification", { reason: decoded.error });
      return res.status(400).send("invalid message");
    }

    const { incident } = decoded;
    const context = { policy: incident.policy_name, incidentId: incident.incident_id, state: incident.state, severity: incident.severity };
    await tracingReady();
    const status = await withSpan("monitoring.alert process", { kind: SpanKind.CONSUMER, attributes: { "alert.policy": incident.policy_name } }, async () => {
      try {
        const url = await getWebhookUrl();
        if (!url?.startsWith("https://")) throw new Error("the alert webhook secret is not an https URL");
        await post(url, formatAlert(incident, { env }));
        log.info("alert posted to Discord", context);
        return 204;
      } catch (err) {
        // 500: Pub/Sub retries with backoff, then dead-letters; nothing is lost.
        log.error("cannot post the alert to Discord, it will be retried", { ...context, status: err.status, err });
        return 500;
      }
    });
    await flushSpans();
    return status === 204 ? res.status(204).end() : res.status(500).send("retry");
  };
}
