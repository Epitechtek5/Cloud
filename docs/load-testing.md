# Load tests

Subject 04 (C08 §8), issue #76. "Scaling cannot be assumed; it must be tested and observable on your monitoring."
Two tests, one per layer, each with a procedure that can be replayed at the defense:

| Layer | What it shows | Tool | Where it runs |
| --- | --- | --- | --- |
| Foundation (CI runners) | the runner node pool scales **up** when jobs queue, stays **bounded**, and scales **down** when they end | `.github/workflows/load-test-runners.yml` | the runners cluster (one cluster, in prd, serves the CI of both environments) |
| Application (serverless) | functions scale, the `pixel.draw` queue buffers then drains, latency and error rate stay healthy | `scripts/load/pixels.k6.js` ([k6](https://k6.io)) | from your machine, against the **dev** gateway |

The numbers of a run go in [Results](#results). A test that was not run is not reported: the table stays empty until
someone has run it and read the dashboards.

## 1. Foundation: runner pool scaling

### What the test does

`load-test-runners` is a `workflow_dispatch` workflow. A `plan` job (GitHub-hosted, so that it does not take a slot of
the pool under test) validates the inputs and builds a matrix; N `burn` jobs then run on `vars.CI_RUNNER` (the PR
scale set) and each burn one CPU for `duration` seconds with a plain shell loop. No secret, no GCP access, no
third-party action.

What is expected, from the real configuration (`k8s/runners/runner-set-values.yaml`, `infra/foundation/variables.tf`):

- a runner pod (runner container plus the dind sidecar) requests about 1.5 CPU; a node is `e2-standard-4`, so about
  2 runners fit on a node;
- the scale set runs at most `maxRunners` pods at once (**4**): the jobs above that stay *queued*, which is the point
  of a bounded fleet;
- the node pool goes from its minimum (1 node) up to at most `runners_max_nodes` (**3**) as pods are scheduled, then
  back down a few minutes after the jobs end (the autoscaler waits before removing an idle node).

### Run it

1. Open the runners dashboard (cluster and runners, #72) and the GKE node pool page, with a 30 minute window.
2. Start the test (6 jobs of 5 minutes by default):

   ```sh
   gh workflow run load-test-runners.yml --ref dev -f jobs=6 -f duration=300
   ```

3. Watch: *Actions > load-test-runners* (4 jobs running, 2 queued), the node count rising on the dashboard, then the
   queued jobs starting as the first ones end. Each `burn` job writes its pod, start and end time to its summary.
4. After the last job ends, keep watching: the node count must come back down. That second half is the part people
   forget to capture.

Capture the dashboard (screenshot or saved time range) and note: peak runner pods, peak nodes, time from dispatch to
the first new node, time from the end of the jobs to the node count back to its minimum.

### Precautions

- **Cost**: the nodes are Spot VMs, at most 3 `e2-standard-4`. A 6 x 5 minute test costs a few cents. The workflow
  caps the inputs (12 jobs, 15 minutes) so that a typo cannot run for hours, and one test runs at a time
  (`concurrency` group).
- **Shared pool**: the PR jobs of the whole team run on the same scale set. Do not start the test while a PR or a
  release is running, or the numbers are not the test's, and a CI run waits in the queue behind it.
- It never touches the trusted pool (deploy, release): the test uses `CI_RUNNER` only.
- To stop it: *Actions > the run > Cancel workflow run*. ARC deletes the pods and the nodes go away by themselves.

## 2. Application: `POST /pixels` through the gateway

### What the test does

`scripts/load/pixels.k6.js` sends `POST /pixels` batches through the API Gateway at a steady request rate (k6
`ramping-arrival-rate`: ramp up, plateau, ramp down), round-robin over the session tokens of the test identities,
with a unique `batchId` and an `X-Correlation-Id: lt-<run id>-<n>` per request. It fails the run if the error rate
reaches 1 %, if p95 passes 1 s, or if less than 99 % of the checks pass (202 and the echoed `batchId`).

Exactly what it loads:

- **gateway and `draw-proxy`** on every request (JWT check, validation, publish to `pixel.draw`);
- **`draw-worker`** and **Firestore** for every pixel the worker accepts;
- a request is answered `202` as soon as it is queued. The worker applies the per-user rate limit *afterwards*, so a
  pixel over the limit still crosses the queue and the worker (it loads them) but is not written. To also exercise
  the writes, raise the limit of the test identities first.

Scaling bounds the dashboard should show (from `infra/serverless/*.tf`): `draw-proxy` up to 10 instances,
`draw-worker` up to 20 instances at concurrency 10.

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
   /admin ratelimit user:@member limit:1000
   ```

   (1000 per minute is the maximum.) Put them back to the default afterwards (`limit:20`).
3. **k6**: `brew install k6` (or the [official packages](https://grafana.com/docs/k6/latest/set-up/install-k6/)).
4. The URL of the dev gateway: `terraform output gateway_url` of the `serverless` stack, or the `gateway_url` output
   in the deploy logs.

### Run it

1. Open the application dashboard (`app_dashboard_url`, see [observability.md](observability.md)) with a 30 minute
   window, and note the time.
2. Run, with a few dozen requests per second to start with:

   ```sh
   k6 run \
     -e GATEWAY_URL=https://<gateway host> \
     -e TOKENS=<token 1>,<token 2> \
     -e RATE=30 -e HOLD_S=180 \
     --summary-export=load-summary.json \
     scripts/load/pixels.k6.js
   ```

   Other inputs (all optional) are documented at the top of the script: `RAMP_S`, `PIXELS_PER_BATCH`, `X0`/`Y0`,
   `RUN_ID`. The painted area is a 256 x 256 square far from the usual drawings (default at 90000, 90000), so a test
   does not destroy someone's art.
3. Watch, in this order:
   - **Functions row**: requests and instances of `draw-proxy` then `draw-worker` rise together; p95 latency stays
     flat; no 5xx; no 429 (a 429 means `max_instances` is reached);
   - **Queues row**: the `pixel.draw.sub` backlog rises, then **drains** after the plateau; oldest unacked age comes
     back to ~0;
   - **DLQ row**: stays at **0**;
   - **Firestore row**: writes follow the accepted pixels;
   - the **brush as a manual demo**: draw with the brush in the web app during the plateau and show the pixels
     appearing in real time while the load runs.
4. Follow one request end to end: set `-e RUN_ID=demo1` so that the ids are known in advance (otherwise `RUN_ID` is
   the start time as `YYYYMMDDHHMMSS`). In the logs, filter on `lt-demo1`; or open the trace of one correlation id
   (`lt-demo1-<n>`) in Cloud Trace.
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
| _not run yet_ | | | | | | |

### Application

| Date | Rate and duration | Identities | Peak instances (proxy / worker) | Peak backlog | Drain time | p95 latency | Error rate | DLQ | Capture |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| _not run yet_ | | | | | | | | | |

## Open-source entries

| Component | Version | Used for | Why it is safe |
| --- | --- | --- | --- |
| [k6](https://github.com/grafana/k6) | 2.x, installed by the person who runs the test (not in the repository, not in any pipeline) | HTTP load generator of the application test | Grafana Labs, AGPL-3.0, widely used and actively maintained; runs the test script on the operator's machine, sends nothing to a third party (no cloud output is configured) and the script imports no remote module |

The foundation test uses no third-party component: a POSIX shell loop and the GitHub-hosted `ubuntu-latest` image.
