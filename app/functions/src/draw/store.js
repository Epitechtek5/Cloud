// Firestore side of the draw worker: one transaction per batch that consumes
// quota (C06 §7, docs/data-model.md §6). It reads the idempotency marker, the
// pause flag and the user's quota, then writes the accepted pixels, the quota,
// the rejected pixels (userEvents) and the marker atomically. A batch that gets
// nothing (paused, quota spent) skips the transaction: marker and rejection in
// one batch write, users/{uid} untouched (#169). Pub/Sub delivers at least
// once: a batch whose marker exists is not applied again (quota untouched).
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
export function createDrawStore(db, { defaultLimit, windowMs, now = Date.now }) {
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

      // Fast rejection, outside the transaction: a batch that gets nothing (paused, or the quota of the
      // current window spent) changes nothing in users/{uid}. Running it in the transaction would only
      // make every batch of a burst contend on that one document, until Firestore aborts them and Pub/Sub
      // dead-letters them. Safe on a plain read: within a window `used` only grows and the window comes
      // from the same `now`, so "nothing left" cannot turn into "something left" before the commit (an
      // /admin ratelimit landing at that instant is the same as the batch arriving a moment earlier).
      const fast = await firestoreSpan("read quota", async () => {
        const [session, user] = await db.getAll(db.doc(SESSION_STATE), userRef);
        const userData = user.exists ? user.data() : {};
        const decision = decideBatch({
          pixels: batch.pixels,
          paused: session.exists && session.data().paused === true,
          user: { used: userData.used, windowStart: toMillis(userData.windowStart), override: userData.override },
          now: now(),
          defaultLimit,
          windowMs,
        });
        return decision.accepted.length === 0 && decision.rejected.length > 0 ? decision : null;
      });
      if (fast) {
        const t = now();
        const outcome = { accepted: [], rejected: fast.rejected.map(toPixel), reason: fast.reason, quota: fast.quota };
        const write = db.batch();
        write.create(markerRef, { uid, outcome, at: FieldValue.serverTimestamp(), expireAt: Timestamp.fromMillis(t + BATCH_TTL_MS) });
        write.set(col(COLLECTIONS.userEvents).doc(batchKey(uid, batch.batchId)), {
          uid,
          type: "rejected",
          reason: fast.reason,
          batchId: batch.batchId,
          pixels: outcome.rejected,
          t: FieldValue.serverTimestamp(),
          expireAt: Timestamp.fromMillis(t + USER_EVENT_TTL_MS),
        });
        try {
          await firestoreSpan("reject batch", () => write.commit());
          return { duplicate: false, ...outcome };
        } catch (err) {
          if (err?.code !== ALREADY_EXISTS) throw err;
          // Already processed (a redelivery): replay the stored outcome, whatever it was.
          return { duplicate: true, ...(await markerRef.get()).data().outcome };
        }
      }

      return firestoreSpan("transaction draw", () => db.runTransaction(async (tx) => {
        const [marker, session, user] = await Promise.all([tx.get(markerRef), tx.get(db.doc(SESSION_STATE)), tx.get(userRef)]);
        if (marker.exists) return { duplicate: true, ...marker.data().outcome };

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

        // Last write wins, ordered by the server timestamp: each pixel is its
        // own document, written whole, so it is never half from one draw and
        // half from another.
        for (const p of decision.accepted)
          tx.set(col(COLLECTIONS.pixels).doc(pixelId(p.x, p.y)), {
            x: p.x,
            y: p.y,
            tile: tileOf(p.x, p.y),
            c: p.color,
            a: uid,
            an: batch.user.name ?? uid,
            t: FieldValue.serverTimestamp(),
          });

        if (decision.quota)
          tx.set(
            userRef,
            { limit: decision.quota.limit, used: decision.quota.used, windowStart: Timestamp.fromMillis(decision.quota.windowStart) },
            { merge: true },
          );

        if (decision.rejected.length > 0)
          tx.set(col(COLLECTIONS.userEvents).doc(batchKey(uid, batch.batchId)), {
            uid,
            type: "rejected",
            reason: decision.reason,
            batchId: batch.batchId,
            pixels: decision.rejected.map(toPixel),
            t: FieldValue.serverTimestamp(),
            expireAt: Timestamp.fromMillis(t + USER_EVENT_TTL_MS),
          });

        const outcome = {
          accepted: decision.accepted.map(toPixel),
          rejected: decision.rejected.map(toPixel),
          reason: decision.reason,
          quota: decision.quota,
        };
        tx.create(markerRef, { uid, outcome, at: FieldValue.serverTimestamp(), expireAt: Timestamp.fromMillis(t + BATCH_TTL_MS) });
        return { duplicate: false, ...outcome };
      }));
    },

    /** Records a batch refused before the transaction (invalid message) for its author. */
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
