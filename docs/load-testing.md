# Load tests

Subject 04 (C08 §8), issue #76. "Scaling cannot be assumed; it must be tested and observable on your monitoring."
Two tests, one per layer, each with a procedure that can be replayed at the defense:

| Layer | What it shows | Tool | Where it runs |
| --- | --- | --- | --- |
| Foundation (CI runners) | the runner node pool scales **up** when jobs queue, stays **bounded**, and scales **down** when they end | `.github/workflows/runners-load.yml` (#72) | the runners cluster (one cluster, in prd, serves the CI of both environments) |
| Application (serverless) | functions scale, the `pixel.draw` queue buffers then drains, latency and error rate stay healthy | `scripts/load/pixels.k6.js` ([k6](https://k6.io)) | from your machine, against the **dev** gateway |

The numbers of a run go in [Results](#results). A test that was not run is not reported: the table stays empty until
someone has run it and read the dashboards.

## 1. Foundation: runner pool scaling

The foundation test is the `runners-load` workflow of the cluster dashboard (#72): N parallel jobs on `CI_RUNNER` (the
PR scale set), each holding its runner and one busy core for a few minutes, one run at a time (`concurrency` group),
with bounded inputs. Its procedure, the expected curves and the timings are in
[observability.md, "Demo: N parallel jobs"](observability.md#demo-n-parallel-jobs): they are not repeated here, so
that there is one runbook for this test.

```sh
gh workflow run runners-load.yml -f jobs=6 -f minutes=8
```

What this page adds is the record of the runs: note, from the cluster dashboard, the peak runner pods, the peak
nodes, the time from dispatch to the first new node, and the time from the end of the jobs to the node count back to
its minimum (expect about 10 idle minutes, the default scale-down delay of the GKE autoscaler), then fill in the
[Foundation results](#foundation).

Two precautions that matter for this layer: the PR jobs of the whole team run on the same scale set, so do not start
the test while a PR or a release is running (the numbers would not be the test's, and that CI run would wait behind
it); and it never touches the trusted pool (deploy, release).

## 2. Application: `POST /pixels` through the gateway

### What the test does

`scripts/load/pixels.k6.js` sends `POST /pixels` batches through the API Gateway at a steady request rate (k6
`ramping-arrival-rate`: ramp up, plateau, ramp down), round-robin over the session tokens of the test identities,
with a unique `batchId`, also sent as the `X-Correlation-Id`, per request: `lt-[<RUN_ID>-]<start time>-<n>`. It fails the run if the error rate
reaches 1 %, if p95 passes 1 s, or if less than 99 % of the checks pass (202 and the echoed `batchId`).

Exactly what it loads:

- **gateway and `draw-proxy`** on every request (JWT check, validation, publish to `pixel.draw`);
- **`draw-worker`** and **Firestore** for every pixel the worker accepts;
- a request is answered `202` as soon as it is queued. The worker applies the per-user rate limit *afterwards*, so a
  pixel over the limit still crosses the queue and the worker (it loads them) but is not written. To also exercise
  the writes, raise the limit of the test identities first.

Scaling bounds the dashboard should show (from `infra/serverless/*.tf`): `draw-proxy` up to 10 instances,
`draw-worker` up to 20 instances at concurrency 10. The worker keeps one warm instance (`draw_worker_min_instances = 1`
on dev and prd, #187): its curve starts at 1, not at 0, and the first batches of a burst no longer wait for a cold start.

### Prerequisites

1. **Session tokens.** The gateway only accepts the JWT that `POST /auth/discord` returns, signed by the
   `auth-discord` service account. We do not mint tokens ourselves: that would need `serviceAccountTokenCreator` on
   that account, which nobody has on purpose (`infra/access/README.md`). Log in to the dev web app with a Discord
   account and copy the `token` of the response of `POST /auth/discord` (devtools, *Network*; same as in
   `scripts/test-pixels-api.sh`). One token per person: use two or three team members' tokens to show several
   identities. **A token lives 10 minutes**: log in right before the run, and the script refuses to start if a token
   would expire before the end (default run: 4 minutes).
2. **Rate limit.** By default a user may draw 20 pixels per minute. To get the writes, an admin runs, for each test
   identity in Discord:

   ```text
   /admin ratelimit user:@member limit:10000
   ```

   (100000 per minute is the maximum since #168; 10000 is plenty for the default run.) Put them back to the default afterwards (`limit:20`).
3. **k6**: `brew install k6` (or the [official packages](https://grafana.com/docs/k6/latest/set-up/install-k6/)).
4. The URL of the dev gateway: `terraform output gateway_url` of the `serverless` stack, or the `gateway_url` output
   in the deploy logs.

### Run it

1. Open the application dashboard (`app_dashboard_url`, see [observability.md](observability.md)) with a 30 minute
   window, and note the time.
2. Run, with a few dozen requests per second to start with:

   ```sh
   read -rs TOKENS && export TOKENS   # paste <token 1>,<token 2>, then Enter (nothing is echoed)
   k6 run \
     -e GATEWAY_URL=https://<gateway host> \
     -e RATE=30 -e HOLD_S=180 \
     --summary-export=load-summary.json \
     scripts/load/pixels.k6.js
   unset TOKENS
   ```

   The tokens are read from the environment: passed with `-e TOKENS=...` they would stay in the shell history and be
   visible to anyone running `ps` on the machine.

   Other inputs (all optional) are documented at the top of the script: `RAMP_S`, `PIXELS_PER_BATCH`, `X0`/`Y0`,
   `RUN_ID`. The painted area is a 256 x 256 square far from the usual drawings (default at 90000, 90000), so a test
   does not destroy someone's art.
3. Watch, in this order:
   - **Functions row**: requests and instances of `draw-proxy` then `draw-worker` rise together; p95 latency stays
     flat; no 5xx; no 429 (a 429 means `max_instances` is reached);
   - **Queues row**: the `pixel.draw.sub` backlog rises, then **drains** after the plateau; oldest unacked age comes
     back to ~0;
   - **DLQ row**: stays at **0**;
   - **Application row, "Draw worker · batches by outcome"**: the accepted batches (empty reason) against the
     `rate_limited` ones. This is the panel that tells whether the pixels are written, not the **Firestore row**: a
     rejected batch also writes a `userEvents` document, so Firestore writes stay up even when every batch is
     rate-limited. A batch dropped as a duplicate is in neither (log line "batch already applied, outcome replayed");
   - the **brush as a manual demo**: draw with the brush in the web app during the plateau and show the pixels
     appearing in real time while the load runs.
4. Follow one request end to end: set `-e RUN_ID=demo1` to label the run. In the logs, filter on `lt-demo1`; or open
   the trace of one correlation id (`lt-demo1-<start time>-<n>`, the start time as `YYYYMMDDHHMMSS` UTC) in Cloud
   Trace. The start time is always in the ids, so a rehearsal and the defense can use the same `RUN_ID` and the same
   accounts: the draw worker keeps a marker per user and `batchId` for 8 days and drops a batch it already knows, so
   reused ids would get their `202` and pass every threshold while nothing is written.
5. After the run: put the rate limits back, and note the numbers (from the dashboard and `load-summary.json`).

### Precautions

- **Dev only.** The gateway of prd is the one the defense shows; do not load it.
- **Cost**: functions, Pub/Sub and Firestore are pay per use. 30 req/s for 4 minutes is about 7 000 requests; at
  that scale the cost is negligible, but a 100x run is not: raise `RATE` step by step and keep an eye on the budget
  alert (`infra/billing`).
- **The writes are real**: the area stays painted. Clear it with `/admin clear` only if nobody else is drawing on dev
  (it erases the whole grid).
- Tokens are credentials: do not paste them in an issue, a PR or a log. They expire in 10 minutes anyway.

## Results

To fill in after a run (date, environment, who ran it, links or screenshots of the dashboards).

### Foundation

| Date | Jobs x duration | Peak runner pods | Peak nodes | Dispatch to first new node | End of jobs to minimum nodes | Dashboard capture |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-04, Raphael-Clenet, prd runners cluster | 6 jobs x 6 min ([run 47339368616](https://github.com/Epitechtek5/Cloud/actions/runs/47339368616), 14 min 30 s in all) | 4 running at most (the PR scale set cap), 3 pending at most | 3, the pool maximum, from 2 at dispatch | 5 s to the autoscaler decision (12:59:29 UTC), node created at 12:59:30, first runner pod running at about 13:00:30 | 6 min 45 s to the first node removal (decision 13:20:39), 14 min 21 s to the minimum (1 node at 13:28:15) | [`foundation-series.png`](load-tests/foundation-series.png) |

How to read these numbers, and what they do not show:

- The run started at 12:59:24 UTC with the pool already at **2 nodes**: a CI job of the team had triggered a scale-up at
  12:54:15, before the test. So the test's own scale-up is **2 to 3 nodes**, and 3 is the
  ceiling (`runners_max_nodes`). A cleaner curve from the minimum needs a run started when the pool is at 1 node and no
  CI is running.
- 6 jobs on a scale set capped at 4 runners: 4 ran at once, the other 2 waited for a runner (the "jobs pending" curve),
  then ran when the first ones finished. That is the bound working, as designed.
- The node that stays is the one hosting the listener of the trusted scale set (the autoscaler logs
  `no.scale.down.node.pod.not.backed.by.controller` for it): the minimum of 1 is that node.
- The scale-down was slower than the "about 10 idle minutes" expected: the first node left 6 min 45 s after the last
  job (the autoscaler needs the node to be unneeded for a while), the second 7 min later.
- The curves are the series of the dashboard panels, read from the Monitoring API (same metrics and aggregations; no secret involved). The node count is also sampled every 20 s from the Compute API
  ([`foundation-nodes.csv`](load-tests/foundation-nodes.csv)); the autoscaler decisions of the window are in
  [`foundation-autoscaler.txt`](load-tests/foundation-autoscaler.txt). The decisions at 13:28:48 are another CI run
  asking for nodes after the test, not part of it.

### Application

| Date | Rate and duration | Identities | Peak instances (proxy / worker) | Peak backlog | Drain time | p95 latency | Error rate | DLQ | Capture |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| _not run yet_ | | | | | | | | | |

## Open-source entries

| Component | Version | Used for | Why it is safe |
| --- | --- | --- | --- |
| [k6](https://github.com/grafana/k6) | 2.x, installed by the person who runs the test (not in the repository, not in any pipeline) | HTTP load generator of the application test | Grafana Labs, AGPL-3.0, widely used and actively maintained; runs the test script on the operator's machine, sends nothing to a third party (no cloud output is configured) and the script imports no remote module |

The foundation test (`runners-load`, #72) uses no third-party component: its jobs run a shell loop on our own runners.
