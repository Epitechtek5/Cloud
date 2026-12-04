// Draw worker against the Firestore emulator: the acceptance criteria of #65.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createDrawStore, MAX_WRITE_ATTEMPTS, QuotaConflict, USER_EVENT_TTL_MS } from "../../src/draw/store.js";
import { MAX_PIXELS_PER_BATCH } from "../../src/lib/events.js";
import { createDrawWorker } from "../../src/draw/worker.js";
import { createLogger } from "../../src/lib/logger.js";
import { response } from "../discord/helpers.js";
import { fakeDiscord, fakePublisher, pushRequest } from "../commands/helpers.js";
import { emulatorDb, emulatorOnly, resetEmulator } from "./helpers.js";

const DB = "draw";

const UID = "123456789012345678";
let clock = Date.UTC(2026, 10, 16, 12, 0, 0);

function setup() {
  const db = emulatorDb(DB);
  const store = createDrawStore(db, { defaultLimit: 20, windowMs: 60_000, now: () => clock });
  const { publisher, published } = fakePublisher();
  const worker = createDrawWorker({ getStore: async () => store, publisher, discord: fakeDiscord(), logger: createLogger({}, { write: () => {} }) });
  const send = async (payload) => {
    const res = response();
    res.end = () => res;
    await worker(pushRequest("pixel.draw", payload), res);
    return res.statusCode;
  };
  return { db, store, published, send };
}

const draw = (batchId, pixels, uid = UID, name = "alice") => ({ batchId, user: { id: uid, name }, source: "web", pixels });
const line = (n, y = 0) => Array.from({ length: n }, (_, i) => ({ x: i, y, color: 0xff0000 }));

beforeEach(async () => {
  clock = Date.UTC(2026, 10, 16, 12, 0, 0);
  if (!emulatorOnly.skip) await resetEmulator(DB);
});

test("21 pixels within a minute: 20 accepted, 1 rejected with a userEvents entry", emulatorOnly, async () => {
  const { db, send, published } = setup();
  assert.equal(await send(draw("b1", line(15))), 204);
  clock += 30_000;
  assert.equal(await send(draw("b2", line(6, 1))), 204);

  assert.equal((await db.collection("pixels").get()).size, 20);
  const user = (await db.doc(`users/${UID}`).get()).data();
  assert.deepEqual([user.used, user.limit], [20, 20]);
  const event = (await db.doc(`userEvents/${UID}_b2`).get()).data();
  assert.equal(event.uid, UID);
  assert.equal(event.type, "rejected");
  assert.equal(event.reason, "rate_limited");
  assert.deepEqual(event.pixels, [{ x: 5, y: 1, color: 0xff0000 }]);
  assert.equal(event.expireAt.toMillis(), clock + USER_EVENT_TTL_MS);
  assert.deepEqual(published[1].payload.rejected, [{ x: 5, y: 1, reason: "rate_limited" }]);

  // A new window one minute later.
  clock += 31_000;
  await send(draw("b3", line(3, 2)));
  assert.equal((await db.doc(`users/${UID}`).get()).data().used, 3);
});

test("pixel documents carry colour, author, tile and a server timestamp", emulatorOnly, async () => {
  const { db, send } = setup();
  await send(draw("b1", [{ x: 300, y: 513, color: 0x00ff00 }]));
  const doc = (await db.doc("pixels/300_513").get()).data();
  assert.deepEqual({ x: doc.x, y: doc.y, tile: doc.tile, c: doc.c, a: doc.a, an: doc.an }, { x: 300, y: 513, tile: "1_2", c: 0x00ff00, a: UID, an: "alice" });
  assert.ok(Math.abs(doc.t.toMillis() - Date.now()) < 60_000);
});

test("redelivering a batch does not double-count the quota", emulatorOnly, async () => {
  const { db, send, published } = setup();
  await send(draw("b1", line(10)));
  await send(draw("b1", line(10)));
  await Promise.all([send(draw("b1", line(10))), send(draw("b1", line(10)))]);
  assert.equal((await db.doc(`users/${UID}`).get()).data().used, 10);
  assert.equal((await db.doc(`processedBatches/${UID}_b1`).get()).data().outcome.accepted.length, 10);
  // The outcome is replayed each time, consumers dedupe on batchId.
  assert.ok(published.every((p) => p.payload.batchId === "b1" && p.payload.pixels.length === 10));
});

test("concurrent batches of one user never exceed the limit", emulatorOnly, async () => {
  const { db, send } = setup();
  await Promise.all(Array.from({ length: 5 }, (_, i) => send(draw(`c${i}`, line(8, i)))));
  assert.equal((await db.doc(`users/${UID}`).get()).data().used, 20);
  assert.equal((await db.collection("pixels").get()).size, 20);
});

test("a stroke of one user spread over several instances: all applied at once, quota exact (#180)", emulatorOnly, async () => {
  const db = emulatorDb(DB);
  const waits = [];
  const retry = { sleep: (ms) => (waits.push(ms), new Promise((r) => setTimeout(r, ms))) };
  // One store per Cloud Run instance: the instances race on users/{uid}, the batches of one instance do not.
  const instances = Array.from({ length: 5 }, () => createDrawStore(db, { defaultLimit: 100_000, windowMs: 60_000, now: () => clock, retry }));
  // A new user: the first groups also race to create users/{uid}.
  const outcomes = await Promise.all(Array.from({ length: 20 }, (_, i) => instances[i % 5].applyBatch(draw(`s${i}`, line(MAX_PIXELS_PER_BATCH, i)))));
  assert.ok(outcomes.every((o) => !o.duplicate && o.accepted.length === MAX_PIXELS_PER_BATCH && o.rejected.length === 0));
  const user = (await db.doc(`users/${UID}`).get()).data();
  assert.equal(user.used, 20 * MAX_PIXELS_PER_BATCH);
  assert.equal((await db.collection("pixels").get()).size, 20 * MAX_PIXELS_PER_BATCH);
  assert.equal((await db.collection("processedBatches").get()).size, 20);
  // The conflicts happened and were settled in the call, not by a Pub/Sub retry.
  assert.ok(waits.length > 0, "the instances did conflict on the quota");
});

test("the batches of one user waiting on one instance are reserved together, without conflict", emulatorOnly, async () => {
  const real = emulatorDb(DB);
  let reads = 0;
  const db = new Proxy(real, {
    get(target, key) {
      if (key === "getAll") return (...refs) => (reads++, target.getAll(...refs));
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const waits = [];
  const store = createDrawStore(db, { defaultLimit: 100_000, windowMs: 60_000, now: () => clock, retry: { sleep: async (ms) => waits.push(ms) } });
  const outcomes = await Promise.all(Array.from({ length: 20 }, (_, i) => store.applyBatch(draw(`g${i}`, line(MAX_PIXELS_PER_BATCH, i)))));
  assert.ok(outcomes.every((o) => !o.duplicate && o.accepted.length === MAX_PIXELS_PER_BATCH));
  // The first batch alone, then the 19 that arrived during its write, in one read and one write.
  assert.equal(reads, 2);
  assert.deepEqual(waits, [], "no conflict on users/{uid}");
  assert.equal((await real.doc(`users/${UID}`).get()).data().used, 20 * MAX_PIXELS_PER_BATCH);
  assert.equal((await real.collection("pixels").get()).size, 20 * MAX_PIXELS_PER_BATCH);
});

test("a group replays the batches decided already and decides the others", emulatorOnly, async () => {
  const db = emulatorDb(DB);
  const store = createDrawStore(db, { defaultLimit: 20, windowMs: 60_000, now: () => clock });
  await store.applyBatch(draw("b1", line(5)));
  // b0 goes alone; b1 (a redelivery) and b2 wait for it and go together.
  const [b0, b1, b2] = await Promise.all([store.applyBatch(draw("b0", line(4, 1))), store.applyBatch(draw("b1", line(5))), store.applyBatch(draw("b2", line(3, 2)))]);
  assert.deepEqual([b0.duplicate, b1.duplicate, b2.duplicate], [false, true, false]);
  assert.deepEqual([b0.accepted.length, b1.accepted.length, b2.accepted.length], [4, 5, 3]);
  assert.equal((await db.doc(`users/${UID}`).get()).data().used, 12, "b1 counted once");
  assert.equal((await db.collection("pixels").get()).size, 12);
});

test("one batch delivered twice at once to two instances is decided once", emulatorOnly, async () => {
  const db = emulatorDb(DB);
  const opts = { defaultLimit: 20, windowMs: 60_000, now: () => clock, retry: { sleep: async () => {} } };
  const outcomes = await Promise.all([createDrawStore(db, opts).applyBatch(draw("twice", line(6))), createDrawStore(db, opts).applyBatch(draw("twice", line(6)))]);
  assert.deepEqual(outcomes.map((o) => o.duplicate).sort(), [false, true]);
  assert.ok(outcomes.every((o) => o.accepted.length === 6));
  assert.equal((await db.doc(`users/${UID}`).get()).data().used, 6);
  assert.equal((await db.collection("pixels").get()).size, 6);
});

test("parallel batches past a tight limit: exactly the limit is accepted, in order of arrival, the rest rejected", emulatorOnly, async () => {
  const db = emulatorDb(DB);
  const store = createDrawStore(db, { defaultLimit: 50, windowMs: 60_000, now: () => clock });
  const outcomes = await Promise.all(Array.from({ length: 10 }, (_, i) => store.applyBatch(draw(`t${i}`, line(12, i)))));
  // One instance: the earliest batches get the quota.
  assert.deepEqual(outcomes.map((o) => o.accepted.length), [12, 12, 12, 12, 2, 0, 0, 0, 0, 0]);
  assert.equal(outcomes.reduce((n, o) => n + o.accepted.length, 0), 50);
  assert.equal(outcomes.reduce((n, o) => n + o.rejected.length, 0), 70);
  assert.equal((await db.doc(`users/${UID}`).get()).data().used, 50);
  assert.equal((await db.collection("pixels").get()).size, 50);
});

test("a quota changed between the read and the write makes the batch decide again from the new value", emulatorOnly, async () => {
  const real = emulatorDb(DB);
  await real.doc(`users/${UID}`).set({ limit: 20, used: 0, windowStart: new Date(clock) });
  let reads = 0;
  // An /admin ratelimit override lands right after the first read of the batch.
  const db = new Proxy(real, {
    get(target, key) {
      if (key === "getAll")
        return async (...refs) => {
          const docs = await target.getAll(...refs);
          if (++reads === 1) await target.doc(`users/${UID}`).update({ override: 3 });
          return docs;
        };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const store = createDrawStore(db, { defaultLimit: 20, windowMs: 60_000, now: () => clock, retry: { sleep: async () => {} } });
  const outcome = await store.applyBatch(draw("b1", line(10)));
  assert.equal(reads, 2);
  assert.deepEqual([outcome.accepted.length, outcome.rejected.length], [3, 7]);
  const user = (await real.doc(`users/${UID}`).get()).data();
  assert.deepEqual([user.used, user.override], [3, 3]);
  assert.equal((await real.collection("pixels").get()).size, 3);
});

test("a batch that keeps losing the race gives up after MAX_WRITE_ATTEMPTS, writing nothing", emulatorOnly, async () => {
  const real = emulatorDb(DB);
  await real.doc(`users/${UID}`).set({ limit: 20, used: 0, windowStart: new Date(clock) });
  let reads = 0;
  const db = new Proxy(real, {
    get(target, key) {
      if (key === "getAll")
        return async (...refs) => {
          const docs = await target.getAll(...refs);
          reads++;
          await target.doc(`users/${UID}`).update({ touchedBy: reads }); // another batch, every time
          return docs;
        };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const store = createDrawStore(db, { defaultLimit: 20, windowMs: 60_000, now: () => clock, retry: { sleep: async () => {} } });
  await assert.rejects(store.applyBatch(draw("b1", line(5))), QuotaConflict);
  assert.equal(reads, MAX_WRITE_ATTEMPTS);
  assert.equal((await real.collection("pixels").get()).size, 0);
  assert.equal((await real.doc(`processedBatches/${UID}_b1`).get()).exists, false);
  assert.equal((await real.doc(`users/${UID}`).get()).data().used, 0);
});

test("pixels not written after the reservation (crash) are written by the redelivery, quota counted once", emulatorOnly, async () => {
  const real = emulatorDb(DB);
  let commits = 0;
  // The function dies on the second write of the batch (the pixels), after the quota was reserved.
  const dying = new Proxy(real, {
    get(target, key) {
      if (key === "batch")
        return () => {
          const write = target.batch();
          const commit = write.commit.bind(write);
          write.commit = async () => {
            if (++commits === 2) throw Object.assign(new Error("instance killed"), { code: 14 });
            return commit();
          };
          return write;
        };
      const v = target[key];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const opts = { defaultLimit: 20, windowMs: 60_000, now: () => clock };
  await assert.rejects(createDrawStore(dying, opts).applyBatch(draw("b1", line(5))), /instance killed/);
  assert.equal((await real.doc(`users/${UID}`).get()).data().used, 5, "quota reserved");
  assert.equal((await real.doc(`processedBatches/${UID}_b1`).get()).data().state, "reserved");
  assert.equal((await real.collection("pixels").get()).size, 0);

  const replayed = await createDrawStore(real, opts).applyBatch(draw("b1", line(5)));
  assert.deepEqual([replayed.duplicate, replayed.accepted.length], [true, 5]);
  assert.equal((await real.collection("pixels").get()).size, 5);
  assert.equal((await real.doc(`processedBatches/${UID}_b1`).get()).data().state, "applied");
  assert.equal((await real.doc(`users/${UID}`).get()).data().used, 5, "not counted twice");
});

test("a marker written before #180 (no state) is replayed without writing its pixels again", emulatorOnly, async () => {
  const db = emulatorDb(DB);
  const outcome = { accepted: [{ x: 1, y: 1, color: 1 }], rejected: [], reason: null, quota: null };
  await db.doc(`processedBatches/${UID}_old`).set({ uid: UID, outcome, at: new Date(clock) });
  const store = createDrawStore(db, { defaultLimit: 20, windowMs: 60_000, now: () => clock });
  const replayed = await store.applyBatch(draw("old", [{ x: 1, y: 1, color: 1 }]));
  assert.equal(replayed.duplicate, true);
  assert.equal((await db.collection("pixels").get()).size, 0);
});

test("the batch markers end applied, and a rejected-only batch never goes through reserved", emulatorOnly, async () => {
  const { db, send } = setup();
  await send(draw("ok", line(20)));
  await send(draw("late", line(2, 1)));
  assert.equal((await db.doc(`processedBatches/${UID}_ok`).get()).data().state, "applied");
  assert.equal((await db.doc(`processedBatches/${UID}_late`).get()).data().state, "applied");
});

test("a burst past the quota is rejected batch by batch, without contention on the user (#169)", emulatorOnly, async () => {
  const { db, send } = setup();
  assert.equal(await send(draw("first", line(20))), 204);
  const before = (await db.doc(`users/${UID}`).get()).updateTime;
  const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => send(draw(`burst${i}`, line(MAX_PIXELS_PER_BATCH, i + 1)))));
  assert.ok(statuses.every((s) => s === 204), `every delivery answered 204, got ${[...new Set(statuses)]}`);
  const user = (await db.doc(`users/${UID}`).get()).data();
  assert.deepEqual([user.used, user.limit], [20, 20]);
  // The mechanism itself: no rejected batch wrote users/{uid}, so none could contend on it. (The emulator
  // queues conflicting transactions instead of aborting them, so the count of 2xx alone would not show it.)
  assert.ok((await db.doc(`users/${UID}`).get()).updateTime.isEqual(before), "users/{uid} was not rewritten");
  const events = await db.collection("userEvents").where("uid", "==", UID).get();
  assert.equal(events.size, 40);
  assert.ok(events.docs.every((d) => d.data().reason === "rate_limited" && d.data().pixels.length === MAX_PIXELS_PER_BATCH));
  assert.equal((await db.collection("processedBatches").get()).size, 41);
});

test("a redelivered rejected batch replays its outcome", emulatorOnly, async () => {
  const { db, send, published } = setup();
  await send(draw("first", line(20)));
  await send(draw("late", line(3, 1)));
  await send(draw("late", line(3, 1)));
  assert.equal((await db.doc(`users/${UID}`).get()).data().used, 20);
  assert.equal((await db.doc(`processedBatches/${UID}_late`).get()).data().outcome.rejected.length, 3);
  const late = published.filter((p) => p.payload.batchId === "late");
  assert.equal(late.length, 2);
  assert.ok(late.every((p) => p.payload.pixels.length === 0 && p.payload.rejected.length === 3));
});

test("an accepted batch redelivered once the quota is spent still replays as accepted", emulatorOnly, async () => {
  const { db, send, published } = setup();
  await send(draw("b1", line(20)));
  await send(draw("b1", line(20))); // the fast path now sees no quota left, the marker wins
  assert.equal((await db.doc(`users/${UID}`).get()).data().used, 20);
  assert.ok(published.every((p) => p.payload.pixels.length === 20));
});

test("two concurrent draws on the same pixel leave a consistent document", emulatorOnly, async () => {
  const { db, send } = setup();
  const other = "223456789012345678";
  await Promise.all([
    send(draw("p1", [{ x: 7, y: 7, color: 0x111111 }], UID, "alice")),
    send(draw("p2", [{ x: 7, y: 7, color: 0x222222 }], other, "bob")),
  ]);
  const doc = (await db.doc("pixels/7_7").get()).data();
  // Whole document from one writer: colour and author always match.
  assert.ok((doc.c === 0x111111 && doc.a === UID && doc.an === "alice") || (doc.c === 0x222222 && doc.a === other && doc.an === "bob"));
});

test("while paused every pixel is rejected (web and /draw), quota untouched", emulatorOnly, async () => {
  const { db, send } = setup();
  await db.doc("session/state").set({ paused: true });
  await send(draw("b1", line(4)));
  await send({ ...draw("b2", line(1)), source: "discord" });
  assert.equal((await db.collection("pixels").get()).size, 0);
  assert.equal((await db.doc(`users/${UID}`).get()).exists, false);
  assert.equal((await db.doc(`userEvents/${UID}_b1`).get()).data().reason, "paused");
  assert.equal((await db.doc(`userEvents/${UID}_b2`).get()).data().reason, "paused");
});

test("the /admin ratelimit override is applied", emulatorOnly, async () => {
  const { db, send } = setup();
  await db.doc(`users/${UID}`).set({ override: 2, limit: 2 });
  await send(draw("b1", line(5)));
  assert.equal((await db.collection("pixels").get()).size, 2);
  assert.deepEqual((await db.doc(`userEvents/${UID}_b1`).get()).data().pixels.length, 3);
});

test("an invalid batch writes a userEvents entry with reason invalid", emulatorOnly, async () => {
  const { db, send } = setup();
  assert.equal(await send(draw("b1", [{ x: 100000, y: 1, color: 1 }])), 204);
  const event = (await db.doc(`userEvents/${UID}_b1`).get()).data();
  assert.deepEqual([event.reason, event.uid, event.pixels], ["invalid", UID, [{ x: 100000, y: 1, color: 1 }]]);
  assert.equal((await db.collection("pixels").get()).size, 0);
});

test("batch ids are scoped per user: the same id from two users draws both", emulatorOnly, async () => {
  const { db, send, published } = setup();
  const other = "223456789012345678";
  await send(draw("same", [{ x: 1, y: 1, color: 0x111111 }], UID, "alice"));
  await send(draw("same", [{ x: 2, y: 2, color: 0x222222 }], other, "bob"));
  assert.equal((await db.doc("pixels/1_1").get()).data().a, UID);
  assert.equal((await db.doc("pixels/2_2").get()).data().a, other);
  assert.ok((await db.doc(`processedBatches/${UID}_same`).get()).exists);
  assert.ok((await db.doc(`processedBatches/${other}_same`).get()).exists);
  assert.deepEqual(
    published.map((p) => [p.payload.userId, p.payload.pixels.map((px) => px.x)]).sort(),
    [[UID, [1]], [other, [2]]].sort(),
  );
});
