// Firestore side of the draw worker (C06 §7, docs/data-model.md §6), in two
// writes per batch:
//
// 1. Reserve: read the idempotency marker, the pause flag and the user's quota
//    without a transaction, decide, then write the quota, the marker (outcome,
//    state "reserved") and the rejected pixels (userEvents) in one small batched
//    write. Optimistic concurrency (#180): the quota is written with the
//    precondition "unchanged since read" (`lastUpdateTime`, or `create` for a
//    user without quota yet). When another batch of the same user wrote it
//    meanwhile, the write fails as a whole and the batch is decided again from a
//    fresh read, at once, in the same call. Only these few documents can
//    conflict, so a lost race is cheap. (A pessimistic transaction made the
//    batches of one stroke wait on each other's lock until Firestore aborted
//    them, and each abort cost a Pub/Sub retry of 10 s and more.)
// 2. Apply: the accepted pixels and the marker moved to "applied", in one
//    unconditional batched write.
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

/** Attempts of one batch before giving the message back to Pub/Sub (each conflict means another batch went through). */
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
 * batches of one stroke stop colliding (full jitter, 5 ms doubling, capped at 200 ms). After `maxAttempts` the conflict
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
 */
export function createDrawStore(db, { defaultLimit, windowMs, now = Date.now, retry = {} }) {
  const col = (name) => db.collection(name);

  return {
    /**
     * Applies a `pixel.draw` batch once.
     * @returns {Promise<{ duplicate: boolean, accepted: object[], rejected: object[], reason: string|null, quota: object|null }>}
     */
    async applyBatch(batch) {
      const { FieldValue, Timestamp } = await firestoreTypes();
      const uid = batch.user.id;
      const markerRef = col(COLLECTIONS.processedBatches).doc(batchKey(uid, batch.batchId));
      const userRef = col(COLLECTIONS.users).doc(uid);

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

      // Step 1: decide and reserve the quota. Only this small write (quota, marker, rejection) can conflict, so a
      // lost race costs a re-read and a few documents, not the pixels.
      const reserved = await retryOnConflict(
        (attempt) =>
          firestoreSpan("reserve quota", async (span) => {
            span.setAttribute("attempt", attempt);
            // No lock: a batch of the same user may write the quota between this read and the commit below,
            // which the precondition on users/{uid} then refuses.
            const [marker, session, user] = await db.getAll(markerRef, db.doc(SESSION_STATE), userRef);
            if (marker.exists) return { marker };

            const t = now();
            const userData = user.exists ? user.data() : {};
            const decision = decideBatch({
              pixels: batch.pixels,
              paused: session.exists && session.data().paused === true,
              user: { used: userData.used, windowStart: toMillis(userData.windowStart), override: userData.override },
              now: t,
              defaultLimit,
              windowMs,
            });
            const outcome = {
              accepted: decision.accepted.map(toPixel),
              rejected: decision.rejected.map(toPixel),
              reason: decision.reason,
              quota: decision.quota,
            };

            const write = db.batch();
            // Only a batch that consumes quota writes it (#169): one that gets nothing (paused, quota spent) changes
            // nothing there and cannot conflict on it.
            if (decision.quota && decision.accepted.length > 0) {
              const quota = { limit: decision.quota.limit, used: decision.quota.used, windowStart: Timestamp.fromMillis(decision.quota.windowStart) };
              if (user.exists) write.update(userRef, quota, { lastUpdateTime: user.updateTime });
              else write.create(userRef, quota);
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
            write.create(markerRef, {
              uid,
              outcome,
              state: outcome.accepted.length > 0 ? RESERVED : APPLIED,
              at: FieldValue.serverTimestamp(),
              expireAt: Timestamp.fromMillis(t + BATCH_TTL_MS),
            });

            try {
              await write.commit();
              return { outcome };
            } catch (err) {
              if (err?.code === FAILED_PRECONDITION) throw new QuotaConflict();
              if (err?.code !== ALREADY_EXISTS) throw err;
              // Two documents are created: the marker (another delivery of this batch decided it meanwhile) or the
              // user's first quota (another batch created it: decide again).
              const decided = await markerRef.get();
              if (decided.exists) return { marker: decided };
              throw new QuotaConflict();
            }
          }),
        retry,
      );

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
