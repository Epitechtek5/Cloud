// Retry loop of the optimistic draw write (#180), without Firestore. The conflicts themselves are tested against the
// emulator (test/emulator/drawStore.test.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_WRITE_ATTEMPTS, QuotaConflict, retryOnConflict } from "../../src/draw/store.js";

const noSleep = { sleep: async () => {}, random: () => 0.5 };

test("returns at once when the first attempt succeeds", async () => {
  const sleeps = [];
  assert.equal(await retryOnConflict(async () => "ok", { sleep: async (ms) => sleeps.push(ms) }), "ok");
  assert.deepEqual(sleeps, []);
});

test("decides again after a quota conflict, with a growing random wait capped at 200 ms", async () => {
  const sleeps = [];
  const attempts = [];
  const result = await retryOnConflict(
    async (i) => {
      attempts.push(i);
      if (i < 8) throw new QuotaConflict();
      return "applied";
    },
    { sleep: async (ms) => sleeps.push(ms), random: () => 0.999 },
  );
  assert.equal(result, "applied");
  assert.deepEqual(attempts, [1, 2, 3, 4, 5, 6, 7, 8]);
  // full jitter below 5 ms * 2^i, never above 200 ms
  assert.deepEqual(sleeps, [9, 19, 39, 79, 159, 199, 199]);
});

test("gives up after MAX_WRITE_ATTEMPTS conflicts: Pub/Sub retries the message", async () => {
  let n = 0;
  await assert.rejects(
    retryOnConflict(async () => {
      n++;
      throw new QuotaConflict();
    }, noSleep),
    QuotaConflict,
  );
  assert.equal(n, MAX_WRITE_ATTEMPTS);
});

test("any other error is not retried", async () => {
  let n = 0;
  const boom = Object.assign(new Error("unavailable"), { code: 14 });
  await assert.rejects(
    retryOnConflict(async () => {
      n++;
      throw boom;
    }, noSleep),
    boom,
  );
  assert.equal(n, 1);
});
