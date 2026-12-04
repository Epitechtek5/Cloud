// Firestore side of the draw worker (C06 §7, docs/data-model.md §6), in two
// writes per batch:
//
// 1. Reserve: read the idempotency marker, the pause flag and the user's quota
//    without a transaction, decide, then write the quota, the marker (outcome,
//    state "reserved") and the rejected pixels (userEvents) in one small batched
//    write. Optimistic concurrency (#180): the quota is written with the
//    precondition "unchanged since read" (`lastUpdateTime`, or `create` for a
//    user without quota yet). When another instance wrote it meanwhile for a
//    batch of the same user, the write fails as a whole and the batch is
//    decided again from a fresh read, at once, in the same call. Only these few
//    documents can conflict, so a lost race is cheap. (A pessimistic
//    transaction made the batches of one stroke wait on each other's lock until
//    Firestore aborted them, and each abort cost a Pub/Sub retry of 10 s and
//    more.)
// 2. Apply: the accepted pixels and the marker moved to "applied", in one
//    unconditional batched write.
//
// The batches of one user that wait on the same instance are reserved together:
// one read and one write decide the whole group, in order of arrival. Every
// batch of a user writes the same users/{uid}, so the batches an instance runs
// at once used to race each other on it: one account at about 50 batches a
// second lost that race until its batches were dead-lettered (load test of
// #195). Now only the instances race, and each race won reserves a group.
//
// The quota is exact: a batch reserves only if the quota it read is still the
// current one. Between the two writes, the quota is spent but the pixels are not
// written yet. If the function dies there (or step 2 fails), the redelivery finds
// the marker "reserved" and writes them: they land late, with a later server
// timestamp, and may then cover a newer pixel of someone else on the same spot.
//
// A batch that gets nothing (paused, quota spent) leaves users/{uid} untouched
// (#169): marker and rejection only. Pub/Sub delivers at least once: a batch
// whose marker exists is not decided again (quota untouched), its pixels are
// written if still missing, and its stored outcome is replayed.
import { firestoreTypes, toMillis } from "../lib/firestore.js";
import { COLLECTIONS, pixelId, SESSION_STATE, tileOf } from "../lib/grid.js";
import { decideBatch } from "./rules.js";
import { firestoreSpan } from "../lib/trace.js";

// Longer than the Pub/Sub retention (7 days).
export const BATCH_TTL_MS = 8 * 24 * 3600 * 1000;
// Rejections only matter to the page that is open (frontend contract §3).
export const USER_EVENT_TTL_MS = 3600 * 1000;

const toPixel = ({ x, y, color }) => ({ x, y, color });

// gRPC status of a `create` on a document that exists.
const ALREADY_EXISTS = 6;
// gRPC status of a write whose `lastUpdateTime` precondition no longer holds.
const FAILED_PRECONDITION = 9;

/** Attempts of one group before giving its messages back to Pub/Sub (each conflict means another group went through). */
export const MAX_WRITE_ATTEMPTS = 25;

// State of a batch marker: quota reserved but pixels not written yet, or done. Markers written before #180 have no
// state: they were written with their pixels, so they count as applied.
const RESERVED = "reserved";
const APPLIED = "applied";

/** Thrown by an attempt that lost the race on the user's quota: decide again from a fresh read. */
export class QuotaConflict extends Error {
  constructor() {
    super("the quota changed since it was read");
    this.name = "QuotaConflict";
  }
}

/**
 * Runs `attempt` until it does not throw `QuotaConflict`, waiting a short random time between tries so that the
 * instances that reserve for one user stop colliding (full jitter, 5 ms doubling, capped at 200 ms). After `maxAttempts` the conflict
 * is thrown: the worker answers an error and Pub/Sub retries the message later.
 */
export async function retryOnConflict(attempt, { maxAttempts = MAX_WRITE_ATTEMPTS, sleep = defaultSleep, random = Math.random } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await attempt(i);
    } catch (err) {
      if (!(err instanceof QuotaConflict) || i >= maxAttempts) throw err;
      await sleep(Math.floor(random() * Math.min(200, 5 * 2 ** i)));
    }
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Most batches reserved by one write: at most 2 writes each (marker, rejection) and the quota, far below the 500 writes
 * of a commit. An instance runs 10 batches at once (draw_worker.tf), so a group stays below anyway.
 */
export const MAX_GROUP_BATCHES = 50;

/**
 * Runs `run(key, items)` one group at a time per key. An item that arrives while a group of its key runs waits, then
 * goes in the next group with every other item that waited, in order of arrival, up to `maxGroup`. Items of
 * different keys never wait on each other. A group never holds two items with the same `idOf`: the second waits for
 * the next group. `run` returns one result per item, in order; when it throws, every item of the group gets the error.
 * @returns {(key: string, item: any) => Promise<any>}
 */
export function groupByKey(run, { maxGroup = MAX_GROUP_BATCHES, idOf = (item) => item } = {}) {
  const queues = new Map();

  const takeGroup = (queue) => {
    const group = [];
    const ids = new Set();
    for (let i = 0; i < queue.length && group.length < maxGroup; ) {
      const id = idOf(queue[i].item);
      if (ids.has(id)) {
        i++;
        continue;
      }
      ids.add(id);
      group.push(...queue.splice(i, 1));
    }
    return group;
  };

  const drain = async (key, queue) => {
    while (queue.length > 0) {
      const group = takeGroup(queue);
      try {
        const results = await run(key, group.map((entry) => entry.item));
        group.forEach((entry, i) => entry.resolve(results[i]));
      } catch (err) {
        for (const entry of group) entry.reject(err);
      }
    }
    queues.delete(key);
  };

  return (key, item) =>
    new Promise((resolve, reject) => {
      const running = queues.get(key);
      const queue = running ?? [];
      queue.push({ item, resolve, reject });
      if (running) return;
      queues.set(key, queue);
      drain(key, queue);
    });
}

/**
 * Document id of a batch's marker and rejection: the client chooses `batchId`,
 * so it is only unique per user. Keyed on it alone, a batch of one user with
 * the id of another user's batch would be dropped as a duplicate and the other
 * user's outcome replayed. The front reads `userEvents` by `uid` and the
 * `batchId` field, never by document id.
 */
export function batchKey(uid, batchId) {
  return `${uid}_${batchId}`;
}

/**
 * @param {import("@google-cloud/firestore").Firestore} db
 * @param {object} options
 * @param {number} options.defaultLimit  pixels per window without override
 * @param {number} options.windowMs
 * @param {() => number} [options.now]
 * @param {object} [options.retry]  options of retryOnConflict (tests)
 */
export function createDrawStore(db, { defaultLimit, windowMs, now = Date.now, retry = {} }) {
  const col = (name) => db.collection(name);
  const markerOf = (uid, batchId) => col(COLLECTIONS.processedBatches).doc(batchKey(uid, batchId));

  // Step 1 for a group of batches of one user: decide each one and reserve the quota of all in one write. Only this
  // small write (quota, markers, rejections) can conflict, so a lost race costs a re-read and a few documents, not the
  // pixels. Resolves, per batch, { outcome } or { marker } (decided already), with the attempts the group took.
  const reserveGroup = async (uid, batches) => {
    const { FieldValue, Timestamp } = await firestoreTypes();
    const userRef = col(COLLECTIONS.users).doc(uid);
    const markerRefs = batches.map((batch) => markerOf(uid, batch.batchId));
    let attempts = 0;

    const results = await retryOnConflict(async (attempt) => {
      attempts = attempt;
      // No lock: another instance may write the quota between this read and the commit below, which the
      // precondition on users/{uid} then refuses.
      const docs = await db.getAll(...markerRefs, db.doc(SESSION_STATE), userRef);
      const [session, user] = docs.slice(batches.length);
      const t = now();
      const paused = session.exists && session.data().paused === true;
      const userData = user.exists ? user.data() : {};
      // The quota as each batch of the group finds it: the batches before it in the group spent theirs first.
      let quotaSeen = { used: userData.used, windowStart: toMillis(userData.windowStart), override: userData.override };
      let spent = null;

      const write = db.batch();
      const decided = batches.map((batch, i) => {
        if (docs[i].exists) return { marker: docs[i] };
        const decision = decideBatch({ pixels: batch.pixels, paused, user: quotaSeen, now: t, defaultLimit, windowMs });
        const outcome = {
          accepted: decision.accepted.map(toPixel),
          rejected: decision.rejected.map(toPixel),
          reason: decision.reason,
          quota: decision.quota,
        };
        // Only a batch that consumes quota changes it (#169): one that gets nothing (paused, quota spent) leaves it as is.
        if (decision.quota && decision.accepted.length > 0) {
          spent = decision.quota;
          quotaSeen = { ...quotaSeen, used: spent.used, windowStart: spent.windowStart };
        }
        if (decision.rejected.length > 0)
          write.set(col(COLLECTIONS.userEvents).doc(batchKey(uid, batch.batchId)), {
            uid,
            type: "rejected",
            reason: decision.reason,
            batchId: batch.batchId,
            pixels: outcome.rejected,
            t: FieldValue.serverTimestamp(),
            expireAt: Timestamp.fromMillis(t + USER_EVENT_TTL_MS),
          });
        write.create(markerRefs[i], {
          uid,
          outcome,
          state: outcome.accepted.length > 0 ? RESERVED : APPLIED,
          at: FieldValue.serverTimestamp(),
          expireAt: Timestamp.fromMillis(t + BATCH_TTL_MS),
        });
        return { outcome };
      });
      if (decided.every((result) => result.marker)) return decided;

      // The quota is written once, as the last batch that consumed some left it; a group that consumes nothing leaves
      // users/{uid} untouched and cannot conflict on it.
      if (spent) {
        const quota = { limit: spent.limit, used: spent.used, windowStart: Timestamp.fromMillis(spent.windowStart) };
        if (user.exists) write.update(userRef, quota, { lastUpdateTime: user.updateTime });
        else write.create(userRef, quota);
      }
      try {
        await write.commit();
        return decided;
      } catch (err) {
        // FAILED_PRECONDITION: the quota changed since it was read. ALREADY_EXISTS: a document created here exists
        // now, the marker of a batch (another delivery of it decided it meanwhile) or the user's first quota
        // (another instance created it). The write failed as a whole: decide the group again from a fresh read, which
        // replays the batches decided meanwhile.
        if (err?.code === FAILED_PRECONDITION || err?.code === ALREADY_EXISTS) throw new QuotaConflict();
        throw err;
      }
    }, retry);

    return results.map((result) => ({ ...result, attempts, group: batches.length }));
  };
  const reserve = groupByKey(reserveGroup, { idOf: (batch) => batch.batchId });

  return {
    /**
     * Applies a `pixel.draw` batch once.
     * @returns {Promise<{ duplicate: boolean, accepted: object[], rejected: object[], reason: string|null, quota: object|null }>}
     */
    async applyBatch(batch) {
      const { FieldValue } = await firestoreTypes();
      const uid = batch.user.id;
      const markerRef = markerOf(uid, batch.batchId);

      // Step 2: the accepted pixels, with the marker moved to "applied". Unconditional, so it never conflicts.
      // Running it twice (a redelivery racing the first delivery) writes the same content again.
      const apply = (outcome) => {
        if (outcome.accepted.length === 0) return Promise.resolve();
        const write = db.batch();
        // Last write wins, ordered by the server timestamp: each pixel is its
        // own document, written whole, so it is never half from one draw and
        // half from another.
        for (const p of outcome.accepted)
          write.set(col(COLLECTIONS.pixels).doc(pixelId(p.x, p.y)), {
            x: p.x,
            y: p.y,
            tile: tileOf(p.x, p.y),
            c: p.color,
            a: uid,
            an: batch.user.name ?? uid,
            t: FieldValue.serverTimestamp(),
          });
        write.update(markerRef, { state: APPLIED });
        return firestoreSpan("write pixels", () => write.commit());
      };

      // A marker that exists: this batch was decided already. Finish it if its pixels are not written yet (the
      // delivery that reserved it died or failed before step 2), then replay its outcome.
      const replay = async (marker) => {
        const { outcome, state } = marker.data();
        if (state === RESERVED) await apply(outcome);
        return { duplicate: true, ...outcome };
      };

      // Step 1, with the batches of the same user waiting on this instance. The span covers the wait for the group.
      const reserved = await firestoreSpan("reserve quota", async (span) => {
        const result = await reserve(uid, batch);
        span.setAttribute("attempt", result.attempts);
        span.setAttribute("batches", result.group);
        return result;
      });

      if (reserved.marker) return replay(reserved.marker);
      await apply(reserved.outcome);
      return { duplicate: false, ...reserved.outcome };
    },

    /** Records a batch refused before it is decided (invalid message) for its author. */
    async rejectInvalid({ batchId, uid, pixels }) {
      const { FieldValue, Timestamp } = await firestoreTypes();
      await firestoreSpan("set userEvents", () => col(COLLECTIONS.userEvents).doc(batchKey(uid, batchId)).set({
        uid,
        type: "rejected",
        reason: "invalid",
        batchId,
        pixels,
        t: FieldValue.serverTimestamp(),
        expireAt: Timestamp.fromMillis(now() + USER_EVENT_TTL_MS),
      }));
    },
  };
}
