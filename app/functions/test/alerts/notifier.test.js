import { test } from "node:test";
import assert from "node:assert/strict";
import { AlertWebhookError, createAlertNotifier, createWebhookPoster, decodeIncident, formatAlert } from "../../src/alerts/notifier.js";
import { alertNotifier } from "../../src/index.js";
import { createLogger } from "../../src/lib/logger.js";
import { captureLogs } from "../lib/helpers.js";
import { response } from "../discord/helpers.js";

const WEBHOOK = "https://discord.com/api/webhooks/1/secret-webhook-token";

/** An incident as Cloud Monitoring publishes it on a Pub/Sub channel (schema 1.2). */
const incident = {
  incident_id: "0.abc123",
  scoping_project_id: "p-dev",
  url: "https://console.cloud.google.com/monitoring/alerting/incidents/0.abc123?project=p-dev",
  started_at: 1764500000,
  ended_at: null,
  state: "open",
  summary: "Undelivered messages for pixel.draw.dlq.sub is above the threshold of 0 with a value of 1.000.",
  observed_value: "1.000",
  threshold_value: "0",
  resource_display_name: "pixel.draw.dlq.sub",
  policy_name: "[dev] DLQ: dead-lettered messages",
  condition_name: "Messages waiting in a dead-letter subscription",
  severity: "Critical",
  documentation: { content: "1. Pull the message: `gcloud pubsub subscriptions pull <sub> --limit 5`", mime_type: "text/markdown" },
};

function push(notification, { raw } = {}) {
  return {
    method: "POST",
    headers: {},
    body: {
      message: { data: raw ?? Buffer.from(JSON.stringify(notification)).toString("base64"), attributes: {}, messageId: "7" },
      subscription: "projects/p/subscriptions/monitoring.alert.sub",
    },
  };
}

function setup({ postFail, secret = WEBHOOK, secretFail } = {}) {
  const out = captureLogs();
  const posts = [];
  const notifier = createAlertNotifier({
    getWebhookUrl: async () => {
      if (secretFail) throw secretFail;
      return secret;
    },
    post: async (url, payload) => {
      if (postFail) throw postFail;
      posts.push({ url, payload });
    },
    env: "dev",
    logger: createLogger({ function: "alert-notifier" }, { write: out.write }),
  });
  const send = async (req) => {
    const res = response();
    res.end = () => res;
    await notifier(req, res);
    return res.statusCode;
  };
  return { send, posts, logs: out.lines };
}

test("decodeIncident reads the incident of a Monitoring notification", () => {
  const { incident: got, version } = decodeIncident(push({ version: "1.2", incident }).body);
  assert.equal(version, "1.2");
  assert.equal(got.policy_name, incident.policy_name);
});

test("decodeIncident refuses what is not an incident", () => {
  assert.match(decodeIncident({}).error, /Pub\/Sub/);
  assert.match(decodeIncident(push(null, { raw: Buffer.from("{nope").toString("base64") }).body).error, /JSON/);
  assert.match(decodeIncident(push({ version: "1.2" }).body).error, /no incident/);
  assert.match(decodeIncident(push({ incident: { ...incident, policy_name: "" } }).body).error, /policy/);
});

test("an open incident is a red embed with its runbook and a link", () => {
  const payload = formatAlert(incident, { env: "dev" });
  const [embed] = payload.embeds;
  assert.equal(embed.title, "🔴 FIRING · [dev] DLQ: dead-lettered messages");
  assert.equal(embed.color, 0xe74c3c);
  assert.equal(embed.url, incident.url);
  assert.match(embed.description, /above the threshold/);
  assert.match(embed.description, /First actions[\s\S]*gcloud pubsub subscriptions pull/);
  const fields = Object.fromEntries(embed.fields.map((f) => [f.name, f.value]));
  assert.equal(fields.Resource, "pixel.draw.dlq.sub");
  assert.equal(fields.Observed, "1");
  assert.equal(fields.Threshold, "0");
  assert.equal(fields.Started, "<t:1764500000:f>");
  assert.equal(fields.Ended, undefined);
  assert.equal(embed.footer.text, "dev · critical · 0.abc123");
  assert.equal(payload.username, "Pixel canvas alerts (dev)");
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
});

test("a closed incident is green, without the runbook, with its end time", () => {
  const [embed] = formatAlert({ ...incident, state: "closed", ended_at: 1764500600 }, { env: "prd" }).embeds;
  assert.equal(embed.title, "✅ RESOLVED · [dev] DLQ: dead-lettered messages");
  assert.equal(embed.color, 0x2ecc71);
  assert.doesNotMatch(embed.description, /First actions/);
  assert.ok(embed.fields.some((f) => f.name === "Ended" && f.value === "<t:1764500600:f>"));
});

test("severity sets the colour; missing values are left out; long texts fit Discord's limits", () => {
  const warning = formatAlert({ ...incident, severity: "Warning", observed_value: "0.12345678" }).embeds[0];
  assert.equal(warning.color, 0xf1c40f);
  assert.ok(warning.title.startsWith("🟡"));
  assert.equal(warning.fields.find((f) => f.name === "Observed").value, "0.1235");
  assert.equal(formatAlert({ ...incident, severity: "Error" }).embeds[0].color, 0xe67e22);

  const bare = formatAlert({ policy_name: "p", state: "open", url: "javascript:alert(1)" }).embeds[0];
  assert.ok(bare.title.startsWith("⚪ FIRING"));
  assert.deepEqual(bare.fields, []);
  assert.equal(bare.url, undefined);

  const long = formatAlert({ ...incident, policy_name: "x".repeat(400), summary: "s".repeat(5000), documentation: { content: "d".repeat(5000) } }).embeds[0];
  assert.ok(long.title.length <= 256);
  assert.ok(long.description.length <= 4096);
});

test("the notifier posts the incident to the webhook and acks", async () => {
  const { send, posts, logs } = setup();
  assert.equal(await send(push({ version: "1.2", incident })), 204);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, WEBHOOK);
  assert.ok(posts[0].payload.embeds[0].title.includes("FIRING"));
  assert.equal(logs.at(-1).message, "alert posted to Discord");
  assert.equal(logs.at(-1).policy, incident.policy_name);
});

test("a Discord failure answers 500 (retried, then dead-lettered) and never logs the webhook URL", async () => {
  const { send, logs } = setup({ postFail: new AlertWebhookError(503) });
  assert.equal(await send(push({ incident })), 500);
  assert.equal(logs.at(-1).severity, "ERROR");
  assert.equal(logs.at(-1).status, 503);
  assert.ok(!JSON.stringify(logs).includes("secret-webhook-token"));
});

test("a missing or invalid webhook secret is retried", async () => {
  assert.equal(await setup({ secretFail: new Error("NOT_FOUND: secret has no version") }).send(push({ incident })), 500);
  assert.equal(await setup({ secret: "not a url" }).send(push({ incident })), 500);
});

test("an invalid message answers 400, anything but POST 405", async () => {
  const { send, posts, logs } = setup();
  assert.equal(await send(push({ version: "1.2" })), 400);
  assert.equal(logs.at(-1).message, "rejected an invalid alert notification");
  assert.equal(await send({ method: "GET", headers: {}, body: {} }), 405);
  assert.equal(posts.length, 0);
});

test("the poster sends JSON and turns a non-2xx answer or a network error into AlertWebhookError", async () => {
  const calls = [];
  const ok = createWebhookPoster({ fetch: async (url, init) => (calls.push({ url, init }), { ok: true, status: 204 }) });
  await ok(WEBHOOK, { content: "hi" });
  assert.equal(calls[0].url, WEBHOOK);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { content: "hi" });

  const rejected = createWebhookPoster({ fetch: async () => ({ ok: false, status: 404 }) });
  await assert.rejects(rejected(WEBHOOK, {}), (err) => err instanceof AlertWebhookError && err.status === 404 && !err.message.includes("secret"));

  const down = createWebhookPoster({ fetch: async () => { throw new Error(`fetch failed ${WEBHOOK}`); } });
  await assert.rejects(down(WEBHOOK, {}), (err) => err instanceof AlertWebhookError && err.status === 0 && !err.message.includes("secret"));
});

test("exports the alert notifier entry point, which only accepts POST", async () => {
  const res = response();
  await alertNotifier({ method: "GET", headers: {}, body: {} }, res);
  assert.equal(res.statusCode, 405);
});
