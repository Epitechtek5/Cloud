import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  Timestamp,
  where,
  type DocumentData,
  type Firestore,
} from 'firebase/firestore';
import type { Doc, RealtimeStore } from './realtime';

/**
 * Largest result of one tile query: Firestore refuses a `limit` above 10 000 (the emulator does not check it), and the
 * rules refuse any bigger one. A tile holds up to 256 x 256 pixels, so a listener that fills up is paged (see watchTile).
 */
export const TILE_QUERY_LIMIT = 10_000;

const data = (d: DocumentData | undefined): Doc => d as Doc;

/** Read-only Firestore listeners (queries mirror docs/frontend-contract.md section 3 and the security rules). */
export function createFirestoreStore(db: Firestore): RealtimeStore {
  return {
    watchTile(tile, sinceMs, onDocs, onError) {
      let active = true;
      let page = 0;
      let stop: () => void = () => {};
      // `t > since` ordered by `t`: a full result holds the oldest TILE_QUERY_LIMIT pixels, and the newer ones (and the
      // pixels repainted later) fall outside it. Then listen again from the newest `t` received, inclusive: pixels of that
      // same millisecond come twice, which is harmless (the same colour is applied again).
      const listen = (from: Timestamp, inclusive: boolean): void => {
        const current = ++page;
        const q = query(
          collection(db, 'pixels'),
          where('tile', '==', tile),
          where('t', inclusive ? '>=' : '>', from),
          orderBy('t'),
          limit(TILE_QUERY_LIMIT),
        );
        // Only added and modified documents are deltas (a repainted pixel is a modification); the first
        // snapshot lists everything newer than the raster as "added".
        stop = onSnapshot(
          q,
          (snap) => {
            if (!active || current !== page) return; // unsubscribed, or a page already replaced
            onDocs(snap.docChanges().filter((c) => c.type !== 'removed').map((c) => data(c.doc.data())));
            if (snap.size < TILE_QUERY_LIMIT) return;
            const last = snap.docs[snap.docs.length - 1]!.get('t') as Timestamp;
            // A whole page within one millisecond cannot move forward inclusively: skip past it.
            const sameMs = inclusive && last.isEqual(from);
            stop();
            listen(last, !sameMs);
          },
          onError,
        );
      };
      listen(Timestamp.fromMillis(sinceMs), false);
      return () => {
        active = false;
        stop();
      };
    },

    watchSession(onDoc, onError) {
      return onSnapshot(doc(db, 'session', 'state'), (snap) => onDoc(data(snap.data())), onError);
    },

    watchUser(uid, onDoc, onError) {
      return onSnapshot(doc(db, 'users', uid), (snap) => onDoc(data(snap.data())), onError);
    },

    watchRejections(uid, afterMs, onDocs, onError) {
      // The rules accept the query only if it filters on our own uid.
      const q = query(collection(db, 'userEvents'), where('uid', '==', uid), where('t', '>', Timestamp.fromMillis(afterMs)));
      return onSnapshot(
        q,
        (snap) => onDocs(snap.docChanges().filter((c) => c.type === 'added').map((c) => data(c.doc.data()))),
        onError,
      );
    },
  };
}
