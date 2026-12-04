// Retry loop of the optimistic draw write (#180) and grouping of the batches of one user, without Firestore. The
// conflicts themselves are tested against the emulator (test/emulator/drawStore.test.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { groupByKey, MAX_WRITE_ATTEMPTS, QuotaConflict, retryOnConflict } from "../../src/draw/store.js";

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

// --- groupByKey ---------------------------------------------------------------

/** A run that records its groups and waits for `release()` before answering each item with `<key>:<item>`. */
function gatedRun({ failOn } = {}) {
  const groups = [];
  const gates = [];
  const run = async (key, items) => {
    groups.push([key, ...items]);
    await new Promise((resolve) => gates.push(resolve));
    if (items.includes(failOn)) throw new Error(`group of ${failOn} failed`);
    return items.map((item) => `${key}:${item}`);
  };
  // Lets the oldest waiting group answer, then gives the next group of its key time to start.
  const release = async () => {
    assert.ok(gates.length > 0, "no group is waiting");
    gates.shift()();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { run, groups, release };
}

test("groupByKey: a call alone runs at once, in a group of its own", async () => {
  const { run, groups, release } = gatedRun();
  const reserve = groupByKey(run);
  const a = reserve("u1", "a");
  assert.deepEqual(groups, [["u1", "a"]]);
  await release();
  assert.equal(await a, "u1:a");
});

test("groupByKey: the calls of one key that wait go together in the next group, in order of arrival", async () => {
  const { run, groups, release } = gatedRun();
  const reserve = groupByKey(run);
  const calls = ["a", "b", "c", "d"].map((item) => reserve("u1", item));
  assert.deepEqual(groups, [["u1", "a"]], "b, c and d wait for the group of a");
  await release();
  assert.deepEqual(groups, [["u1", "a"], ["u1", "b", "c", "d"]]);
  await release();
  assert.deepEqual(await Promise.all(calls), ["u1:a", "u1:b", "u1:c", "u1:d"]);
});

test("groupByKey: keys do not wait on each other", async () => {
  const { run, groups, release } = gatedRun();
  const reserve = groupByKey(run);
  const a = reserve("u1", "a");
  const b = reserve("u2", "b");
  assert.deepEqual(groups, [["u1", "a"], ["u2", "b"]], "u2 runs while u1 is still running");
  await release();
  await release();
  assert.deepEqual(await Promise.all([a, b]), ["u1:a", "u2:b"]);
});

test("groupByKey: at most maxGroup items per group", async () => {
  const { run, groups, release } = gatedRun();
  const reserve = groupByKey(run, { maxGroup: 2 });
  const calls = ["a", "b", "c", "d", "e"].map((item) => reserve("u1", item));
  for (let i = 0; i < 3; i++) await release();
  assert.deepEqual(groups, [["u1", "a"], ["u1", "b", "c"], ["u1", "d", "e"]]);
  assert.deepEqual(await Promise.all(calls), ["u1:a", "u1:b", "u1:c", "u1:d", "u1:e"]);
});

test("groupByKey: an id already in the group waits for the next one (a redelivery racing its first delivery)", async () => {
  const { run, groups, release } = gatedRun();
  const reserve = groupByKey(run, { idOf: (item) => item.slice(0, 1) });
  const calls = ["a", "b1", "b2", "c"].map((item) => reserve("u1", item));
  for (let i = 0; i < 3; i++) await release();
  assert.deepEqual(groups, [["u1", "a"], ["u1", "b1", "c"], ["u1", "b2"]]);
  assert.deepEqual(await Promise.all(calls), ["u1:a", "u1:b1", "u1:b2", "u1:c"]);
});

test("groupByKey: a failed group fails its own calls only, and the next group still runs", async () => {
  const { run, groups, release } = gatedRun({ failOn: "b" });
  const reserve = groupByKey(run, { maxGroup: 2 });
  // Settled from the start: a rejection nobody waits on yet would fail the test run.
  const outcomes = Promise.allSettled(["a", "b", "c", "d"].map((item) => reserve("u1", item)));
  for (let i = 0; i < 3; i++) await release();
  const settled = await outcomes;
  assert.deepEqual(groups, [["u1", "a"], ["u1", "b", "c"], ["u1", "d"]]);
  assert.deepEqual(
    settled.map((s) => (s.status === "fulfilled" ? s.value : s.reason.message)),
    ["u1:a", "group of b failed", "group of b failed", "u1:d"],
  );
});

test("groupByKey: once a key has nothing waiting, its next call runs at once again", async () => {
  const { run, groups, release } = gatedRun();
  const reserve = groupByKey(run);
  const a = reserve("u1", "a");
  await release();
  await a;
  const b = reserve("u1", "b");
  assert.deepEqual(groups, [["u1", "a"], ["u1", "b"]]);
  await release();
  assert.equal(await b, "u1:b");
});
