// Application load test (#76): POST /pixels through the API Gateway at a steady request rate,
// to show the web proxy and the draw worker scaling, the pixel.draw queue buffering then
// draining, and the latency and error rate staying healthy. Procedure and how to read the
// dashboards: docs/load-testing.md.
//
//   read -rs TOKENS && export TOKENS     # paste the tokens, comma separated, then Enter
//   k6 run \
//     -e GATEWAY_URL=https://<gateway host> \
//     -e RATE=30 -e HOLD_S=180 \
//     --summary-export=load-summary.json \
//     scripts/load/pixels.k6.js
//
// Inputs (`-e`, or the environment: k6 reads both):
//   GATEWAY_URL         base URL of the API Gateway of the environment (no trailing slash needed)   required
//   TOKENS              session JWTs of the test identities, comma separated: the `token` that
//                       POST /auth/discord returns. They live 10 minutes (see docs/load-testing.md)  required
//                       Export it rather than pass it with `-e`: `-e` leaves the tokens in the shell
//                       history and in the process list (`ps`)
//   RATE                requests per second at the plateau, one batch per request                    default 20
//   RAMP_S, HOLD_S      seconds to ramp up (and down), seconds at the plateau                        default 30, 180
//   PIXELS_PER_BATCH    pixels in each batch (1 to 256)                                              default 1
//   X0, Y0              top-left corner of the 256 x 256 area that gets painted                      default 90000, 90000
//   RUN_ID              label of the run, to find it in the logs (1 to 24 of A-Z a-z 0-9 . _ -)     optional
//
// Every batch has the id `lt-[<RUN_ID>-]<start>-<n>`, also sent as its `X-Correlation-Id`, where
// <start> is the start time (YYYYMMDDHHMMSS, UTC) and n counts the requests: filter the logs and
// Cloud Trace on `lt-<RUN_ID>` to follow one request from the gateway to the worker.
//
// The start time is always in the id, even with a RUN_ID: the draw worker keeps a marker per user
// and batchId for 8 days (BATCH_TTL_MS, app/functions/src/draw/store.js) and drops a known batch
// as a duplicate. Ids made of RUN_ID and n alone would make a second run with the same RUN_ID and
// the same accounts a silent no-op: every 202 and every threshold pass, the worker writes nothing.
//
// A request is answered 202 as soon as the batch is queued, whatever the user's rate limit says:
// the draw worker applies the limit afterwards and rejects what is over it. Rejected pixels still
// go through the queue and the worker, so they load the system, but they are not written. To
// write them all, raise the limit of each test identity first (/admin ratelimit, max 100000 per
// minute and per user), see docs/load-testing.md.
import http from "k6/http";
import encoding from "k6/encoding";
import exec from "k6/execution";
import { check, fail } from "k6";
import { Counter } from "k6/metrics";

const GRID_SIZE = 100_000;
const AREA = 256;
// Session tokens expire after 600 s; leave a margin so a token never dies in the middle of the run.
const EXPIRY_MARGIN_S = 30;

const int = (value, fallback) => (value === undefined || value === "" ? fallback : Number.parseInt(value, 10));

const GATEWAY_URL = (__ENV.GATEWAY_URL || "").replace(/\/+$/, "");
const TOKENS = (__ENV.TOKENS || "")
  .split(",")
  .map((t) => t.trim())
  .filter(Boolean);
const RATE = int(__ENV.RATE, 20);
const RAMP_S = int(__ENV.RAMP_S, 30);
const HOLD_S = int(__ENV.HOLD_S, 180);
const PIXELS_PER_BATCH = int(__ENV.PIXELS_PER_BATCH, 1);
const X0 = int(__ENV.X0, 90_000);
const Y0 = int(__ENV.Y0, 90_000);
const RUN_ID = (__ENV.RUN_ID || "").trim();
const TOTAL_S = 2 * RAMP_S + HOLD_S;

const pixelsSent = new Counter("pixels_sent");

export const options = {
  scenarios: {
    pixels: {
      executor: "ramping-arrival-rate",
      startRate: 1,
      timeUnit: "1s",
      // Enough virtual users to hold RATE even if the gateway answers in a second.
      preAllocatedVUs: Math.max(20, RATE * 2),
      maxVUs: Math.max(100, RATE * 5),
      stages: [
        { target: RATE, duration: `${RAMP_S}s` },
        { target: RATE, duration: `${HOLD_S}s` },
        { target: 0, duration: `${RAMP_S}s` },
      ],
    },
  },
  thresholds: {
    // The run fails if the system is not healthy under the load.
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<1000"],
    checks: ["rate>0.99"],
  },
};

function expiry(token) {
  try {
    const claims = JSON.parse(encoding.b64decode(token.split(".")[1], "rawurl", "s"));
    return typeof claims.exp === "number" ? claims.exp : null;
  } catch {
    return null;
  }
}

export function setup() {
  // Tokens are credentials: https only (plain http is accepted for a local mock of the gateway).
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(GATEWAY_URL);
  if (!GATEWAY_URL.startsWith("https://") && !local) fail("GATEWAY_URL is required and must be an https:// URL");
  if (TOKENS.length === 0) fail("TOKENS is required: at least one session JWT");
  if (PIXELS_PER_BATCH < 1 || PIXELS_PER_BATCH > 256) fail("PIXELS_PER_BATCH must be between 1 and 256");
  if (X0 < 0 || Y0 < 0 || X0 + AREA > GRID_SIZE || Y0 + AREA > GRID_SIZE) fail("X0 and Y0 must keep the 256 x 256 area inside the grid");
  // The ids must fit the batchId and correlation id patterns of the proxy (and 64 characters).
  if (RUN_ID !== "" && !/^[A-Za-z0-9._-]{1,24}$/.test(RUN_ID)) fail("RUN_ID must be 1 to 24 letters, digits, '.', '_' or '-'");

  const now = Math.floor(Date.now() / 1000);
  TOKENS.forEach((token, i) => {
    const exp = expiry(token);
    if (exp === null) fail(`TOKENS[${i}] is not a session JWT`);
    const left = exp - now;
    if (left < TOTAL_S + EXPIRY_MARGIN_S) {
      fail(`TOKENS[${i}] expires in ${left} s but the run lasts ${TOTAL_S} s: log in again, or shorten HOLD_S`);
    }
  });
  // Unique per run, even when a RUN_ID is reused (see the header).
  const start = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return { runId: RUN_ID === "" ? start : `${RUN_ID}-${start}` };
}

export default function ({ runId }) {
  const n = exec.scenario.iterationInTest;
  // Round robin over the identities, so that several users share the load.
  const token = TOKENS[n % TOKENS.length];

  const pixels = [];
  for (let i = 0; i < PIXELS_PER_BATCH; i++) {
    pixels.push({
      x: X0 + Math.floor(Math.random() * AREA),
      y: Y0 + Math.floor(Math.random() * AREA),
      color: Math.floor(Math.random() * 0x1000000),
    });
  }

  const res = http.post(`${GATEWAY_URL}/pixels`, JSON.stringify({ batchId: `lt-${runId}-${n}`, pixels }), {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-Correlation-Id": `lt-${runId}-${n}`,
    },
    tags: { name: "POST /pixels" },
  });

  const accepted = check(res, {
    "accepted (202)": (r) => r.status === 202,
    "batch id echoed": (r) => r.status !== 202 || r.json("batchId") === `lt-${runId}-${n}`,
  });
  if (accepted) pixelsSent.add(PIXELS_PER_BATCH);
}
