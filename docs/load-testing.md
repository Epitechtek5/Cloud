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

   The limit is in pixels per minute and must cover what one account sends: `RATE x PIXELS_PER_BATCH x 60` at the
   plateau, divided by the number of accounts. **10000 only covers the default run** (`RATE=20`, `PIXELS_PER_BATCH=1`,
   1 200 pixels a minute). The recorded run (60 requests a second of 10 pixels, 36 000 pixels a minute at the plateau) used the
   maximum, 100000 (since #168). With too low a limit the worker rejects the surplus for quota, and a batch that gets
   nothing writes nothing on `users/{uid}` (#169): the test would then load the quota document much less than it
   claims to, so always record the limit with the run. Put the limits back to the default afterwards (`limit:20`).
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
   - **DLQ row**: stays at **0**, for every dead-letter queue of the path (`pixel.draw.dlq.sub` and also `pixel.processed.dlq.sub`: the worker can be healthy while the tile renderer behind it is not);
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
| 2026-12-04, Raphael-Clenet, prd runners cluster | 6 jobs x 6 min ([run 47339368616](https://github.com/Epitechtek5/Cloud/actions/runs/47339368616), 14 min 30 s in all) | 4 runner pods running at most (the PR scale set cap); at most 2 jobs waiting for a runner | 3, the pool maximum, from 2 at dispatch | 5 s to the autoscaler decision (12:59:29 UTC), node created at 12:59:30, first runner pod running at about 13:00:30 | 6 min 45 s to the first node removal (decision 13:20:39), 14 min 21 s to the minimum (1 node at 13:28:15) | [`foundation-series.png`](load-tests/foundation-series.png) |

How to read these numbers, and what they do not show:

- The run started at 12:59:24 UTC with the pool already at **2 nodes**: a CI job of the team had triggered a scale-up at
  12:54:15, before the test. So the test's own scale-up is **2 to 3 nodes**, and 3 is the
  ceiling (`runners_max_nodes`). A cleaner curve from the minimum needs a run started when the pool is at 1 node and no
  CI is running.
- 6 jobs on a scale set capped at 4 runners: 4 ran at once, the other 2 **jobs** waited for a runner (the "jobs pending"
  curve; the table counts pods for the running ones and jobs for the waiting ones), then ran when the first ones finished. That is the bound working, as designed.
- The node that stays is the one hosting the listener of the trusted scale set (the autoscaler logs
  `no.scale.down.node.pod.not.backed.by.controller` for it): the minimum of 1 is that node.
- **Scale-down.** The first node was removed 6 min 45 s after the *last* job ended (13:13:53), the second about 7 min
  later (13:27:36). Measured from the last job this is faster than the "about 10 idle minutes" expected, but the last
  job is the wrong origin: the second wave had only 2 jobs (3 and 5, from 13:07:35), the 4 jobs of the first wave
  having ended by 13:07:15. If the capacity freed then was enough to drop a node, that node was unneeded from about
  13:07:15 and left 13 min 24 s later, slower than the 10 minutes. Only the return to the minimum is clearly slower than expected
  (14 min 21 s after the last job). Which of the two it is cannot be told from these series: it would take a run
  with one wave only.
- The curves are the series of the dashboard panels, read from the Monitoring API (same metrics and aggregations; no secret involved). The node count is also sampled every 20 s from the Compute API
  ([`foundation-nodes.csv`](load-tests/foundation-nodes.csv)); the autoscaler decisions of the window are in
  [`foundation-autoscaler.txt`](load-tests/foundation-autoscaler.txt). The decisions at 13:28:48 are another CI run
  asking for nodes after the test, not part of it.

### Application

| Date | Rate and duration | Identities | Rate limit of the account | Peak instances (proxy / worker) | Peak backlog | Backlog back to 0 | p95 latency | Error rate | DLQ | Capture |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-04, Raphael-Clenet, dev | k6 `RUN_ID=fin1`: 10 814 requests of 10 pixels (52 req/s on average, 60 planned at the plateau), 3 min 30 s from 13:39:14 UTC | **1** account | **100000 pixels a minute** (the maximum): no batch rejected for quota, 6 043 batches applied (60 429 pixels), `limit` 100000 on each of them in the worker logs | 10 / 20, **both at their ceiling** | 8 585 messages (13:45 UTC) | 13:57 UTC, 14 min after k6 ended (13:42:44): partly because **4 773 messages were moved to the DLQ**, not because they were processed | gateway side (k6): 430 ms. `draw-worker`: 8 to 11.5 s | 0 % at the gateway (every request `202`); **4 773 batches (44 %) dead-lettered** | **232 to 5 005: did not stay at 0** | [`app-dashboard-series.png`](load-tests/app-dashboard-series.png), [median trace](load-tests/app-trace-median.png), [slowest worker span](load-tests/app-trace-slowest.png), [k6](load-tests/k6-output.txt) |
| 2026-12-04, Zeishy, dev, after #197 (`draw-worker` revision `00024`, built from `0b5c86e`) | k6 `RUN_ID=fix1`, same settings as `fin1`: 10 814 requests of 10 pixels (`RATE=60`, `RAMP_S=30`, `HOLD_S=150`), from 21:22:57 to 21:26:28 UTC | **1** account | **100000 pixels a minute**: 10 814 of 10 814 batches applied, no pixel rejected for quota (worker logs) | 10 / 12 | 74 messages (21:26 UTC) | about 1 min 30 s after k6 ended (21:28 UTC), nothing sent to the DLQ | gateway side (k6, as reported by Zeishy): 226 ms. `draw-worker`: 2.0 s at most on the 30 s series of the chart (Zeishy read 4.0 s on 1-minute buckets, not rechecked) | 0 % at the gateway; 20 deliveries answered `5xx` (`QuotaConflict`) and were applied at the retry | `pixel.draw.dlq.sub`: **0 to 0**. **`pixel.processed.dlq.sub`: 0 to 264**, see below | [`app-fix1-dashboard-series.png`](load-tests/app-fix1-dashboard-series.png), [downstream](load-tests/app-fix1-downstream.png), [median trace](load-tests/app-fix1-trace-median.png), [slowest span](load-tests/app-fix1-trace-slowest.png) (the k6 summary of this run is not in the repository) |

How to read this run, and what it does not show:

- **The entry holds.** Gateway, `draw-proxy` and the queue took 10 814 requests with no error, p95 430 ms, max 4.3 s, and
  the three k6 thresholds pass. `draw-proxy` scaled to its ceiling of 10 instances, `draw-worker` to its ceiling of 20.
- **The worker side does not.** The batches of one user all update the same quota document `users/{uid}`. At about
  50 batches a second the optimistic reservation of #181 loses the race again and again: the worker logs
  `QuotaConflict: the quota changed since it was read`, retries (up to `MAX_WRITE_ATTEMPTS`, 25) and each batch holds
  its slot for seconds. A quick capacity check supports this: a delivery that fails holds its slot for about 10 s
  (25 attempts of about 400 ms), and 20 instances at concurrency 10 are 200 slots, so at most about 20 batches a
  second can be in that state, against about 50 coming in. The 20 instances are then full (Cloud Run answers "aborted after waiting too
  long for an available instance", 391 times in the logs), Pub/Sub redelivers, and a batch is dead-lettered after 5
  attempts (`max_delivery_attempts`). The result is a queue that grows to 8 585 messages and 44 % of the batches in the
  DLQ, so their pixels were not written.
- **This is the worst case for that mechanism, not a typical load**: one account sending about 520 pixels a second.
  The rate limit of that account was 100000 a minute, so nothing was rejected for quota and every batch reached the
  quota document: with a lower limit, the batches that get nothing write nothing on `users/{uid}` (#169) and the
  contention would have been lower. The cause was addressed by #197 (the batches of one user that wait on an instance
  are reserved together, in one read and one write, so only the instances race on `users/{uid}`, 20 at most instead
  of 200 batches), and run `fix1` below measures it.
- The test therefore did what it is for: it found a limit. On this first run the DLQ criterion of step 3 of "Run it" ("stays at 0") is **not met**, and the
  DLQ of dev now holds 4 773 more messages than before the run (232 before): they are not redriven.
- **Reading the traces.** Both traces are **failed deliveries**: each has exactly 25 `firestore reserve quota` spans,
  which is `MAX_WRITE_ATTEMPTS`, so both gave up on `QuotaConflict` (and went back to Pub/Sub). Even the median trace is a
  failure, which is the strongest evidence of the mechanism. The median trace
  ([`app-trace-median.txt`](load-tests/app-trace-median.txt)) shows
  `POST /pixels` and `pixel.draw publish` in 27 ms, then **257 s** in the queue before `pixel.draw process`, which
  itself takes 10.6 s. The slowest one ([`app-trace-slowest.txt`](load-tests/app-trace-slowest.txt)) is a
  `pixel.draw process` of 12.6 s with 25 attempts of `firestore reserve quota`; it has no `POST /pixels` root span
  (the console reports a missing parent), so it only measures the worker. The two traces are the median and the
  maximum of the duration of the first span found for each correlation id among the first 3 000 traces of the run, not
  an end-to-end latency.
- **The panel "requests per second" of `draw-proxy` read twice the real rate** (about 120 req/s while k6 sent 60 at
  most), and the cause is known (#197): Cloud Run writes `request_count` once a minute, and on a short time range the
  console aligned the panel on 30 s, so `ALIGN_RATE` divided a one-minute count by 30 s. Read from the Monitoring API
  for 13:41 to 13:42 UTC (3 591 requests): 59.9 req/s at 60 s, 119.7 at 30 s, 359 at 10 s. The k6 count was right.
  The charts of this page were drawn from the series as they stood on the dashboard, so the `draw-proxy` curve of
  [`app-dashboard-series.png`](load-tests/app-dashboard-series.png) is the doubled one; since #197 every chart of the
  dashboard has `minAlignmentPeriod = "60s"`. The k6 count stays the reference for the request rate.
- The charts are the series of the dashboard panels read from the Monitoring API, as for the foundation test; the
  console screenshots taken in parallel are not in the repository.

### Second run, after #197 (`fix1`)

Run by Zeishy on dev once #197 was deployed, with the settings of `fin1` (same rate, same lots of 10 pixels, one account,
the same limit of 100000 a minute), so the two rows compare directly. The figures below come from the worker logs
(filtered on `lt-fix1`), the Monitoring API (same series as the dashboard) and the k6 summary reported by Zeishy.

| | `fin1` (before #197) | `fix1` (after #197) |
| --- | --- | --- |
| Requests (k6) | 10 814, all `202` | 10 814, all `202` |
| Batches applied by the worker (log "batch applied") | 6 043 (4 773 dead-lettered) | **10 814 of 10 814**, 0 pixel rejected |
| `pixel.draw.dlq.sub` | 232 to 5 005 | **0 to 0** |
| Peak backlog of `pixel.draw.sub` | 8 585 | **74** |
| Backlog back to 0 | about 14 min after k6 ended | **about 1 min 30 s after** |
| Oldest unacked message of `pixel.draw.sub` | 257 s in the median trace | **3 s** at most |
| Peak instances, proxy / worker | 10 / 20, both at their ceiling | 10 / **12** |
| "aborted after waiting … for an available instance" on `draw-worker` | 391 | **0** |
| Deliveries answered by the worker (request log of `draw-worker`, redeliveries included) | 6 133 `2xx`, 13 224 `5xx` and 22 183 `4xx`, 13:39 to 14:05 UTC | 10 841 `2xx`, **20** `5xx`, 21:22 to 21:31 UTC |

- **The cause is fixed, not gone.** 20 deliveries still ended in `QuotaConflict` ("processing failed, the message will
  be retried"): two instances wrote the same `users/{uid}` at the same moment. Pub/Sub redelivered them and they were
  applied at the next attempt. This is what #197 changes: only the instances race on the quota document, no longer
  every batch. The sentence of the first run "several accounts would spread the conflicts" is no longer needed: one
  account is the hardest case for the quota document (every batch targets it), and no multi-account run is planned.
- **The traces show the whole path.** The median trace ([`app-fix1-trace-median.txt`](load-tests/app-fix1-trace-median.txt))
  goes from `POST /pixels` to `pixel.processed publish` in about 140 ms, with one `firestore reserve quota` span of
  33 ms (the spans are one per batch since #197, with the attributes `batches` and `attempt`), against 257 s in the queue
  for the median of `fin1`.
- **The bottleneck moved behind the worker: the tile renderer.** The DLQ criterion of "Run it" holds for
  `pixel.draw.dlq.sub` but **not for `pixel.processed.dlq.sub`**, which went from 0 to **264** messages during this run
  ([`app-fix1-downstream.png`](load-tests/app-fix1-downstream.png)):
  - the backlog of `pixel.processed.sub` peaked at 5 408 messages (21:28 UTC) and was back to 0 at 21:33;
  - `tile-renderer` reached its ceiling of 10 instances at 21:25 and refused up to about 2 700 requests a minute with
    `429` ("aborted after waiting … for an available instance"); `draw-worker` had none, and `fin1` had none on the
    renderer (the slow worker fed it slowly);
  - the slowest trace ([`app-fix1-trace-slowest.txt`](load-tests/app-fix1-trace-slowest.txt)) is a `pixel.processed process`
    of 20.6 s made of Firestore transactions and rollbacks.
- **What it costs, and what is not known.** The pixels are all in Firestore (the worker is the only writer of the grid
  and applied every batch), and the front applies `t > version` on top of a raster, so a late raster does not hide a
  pixel. The rasters of the touched tiles may stay behind until a later message re-renders them: **not checked** after
  this run. Why the renderer saturates is not established. A likely factor is the test itself: every batch paints the same
  256 x 256 square, so at most 4 tiles, and every message of the run contends for the lease of those few tiles
  (`tileState/{tx}_{ty}`, see [functions.md](functions.md)). A load spread over the grid was not tested, so it is not
  known whether a real crowd reaches this. The 264 messages stay in the DLQ of dev, with the alert at 0.
- **Not from the test:** 27 more batches at 21:29 UTC came from a manual drawing in the web app after the run (they are in
  the 10 841 "batch applied" lines of the window, not in the 10 814 of the run).
- The `draw-proxy` curve of [`app-fix1-dashboard-series.png`](load-tests/app-fix1-dashboard-series.png) is again the doubled
  one (about 120 req/s for 60 sent): the series were read at 30 s, as the console showed them before #197.

## Open-source entries

| Component | Version | Used for | Why it is safe |
| --- | --- | --- | --- |
| [k6](https://github.com/grafana/k6) | 2.x, installed by the person who runs the test (not in the repository, not in any pipeline) | HTTP load generator of the application test | Grafana Labs, AGPL-3.0, widely used and actively maintained; runs the test script on the operator's machine, sends nothing to a third party (no cloud output is configured) and the script imports no remote module |

The foundation test (`runners-load`, #72) uses no third-party component: its jobs run a shell loop on our own runners.
