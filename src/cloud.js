/* ============================================================
   Job record sync with the Loop Lab server.

   Records and point lists are kept in this browser and mirrored to the
   server, so the same jobs show up on any device that has the sync key.
   Each record carries updatedAt and the newer copy wins, in either
   direction. Deletes travel as tombstones so a record removed on one
   device doesn't come back from another.
   ============================================================ */

import { getSnapshot, storeSnapshot, snapshotTimes } from "./ede.js";

const KEY = "looplab.syncKey";

export const getKey = () => { try { return localStorage.getItem(KEY) || ""; } catch { return ""; } };
export const setKey = (k) => { try { if (k) localStorage.setItem(KEY, k); else localStorage.removeItem(KEY); } catch { /* fine */ } };

async function call(method, path, body, key = getKey()) {
  let r;
  try {
    r = await fetch(path, {
      method, cache: "no-store",
      headers: { "Content-Type": "application/json", "x-records-key": key },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Couldn't reach the Loop Lab server.");
  }
  let j = {};
  try { j = await r.json(); } catch { /* not JSON */ }
  if (!r.ok) {
    const e = new Error(j.error || (r.status === 404 ? "This server doesn't have job record sync." : `The server answered ${r.status}.`));
    e.status = r.status;
    throw e;
  }
  return j;
}

const enc = encodeURIComponent;
export const checkKey = (k) => call("POST", "/api/records/check", {}, k);
const list = () => call("GET", "/api/records");
const put = (r) => call("PUT", `/api/records/${enc(r.id)}`, { record: r });
const del = (id, at) => call("DELETE", `/api/records/${enc(id)}?at=${at}`);
const putSnap = (snap) => call("PUT", `/api/records/${enc(snap.id)}/snapshot`, { snapshot: snap });
export const fetchSnapshot = (id) => call("GET", `/api/records/${enc(id)}/snapshot`).then((j) => j.snapshot);

/**
 * Two-way sync. Takes this browser's records, returns the merged set and
 * the server's snapshot timestamps. Point lists are pushed when this
 * browser's is newer; they're pulled lazily, when a record is opened.
 */
export async function sync(local) {
  const remote = await list();
  const rr = remote.records || {};
  const out = { ...local };
  let pushed = 0, pulled = 0;
  for (const id of new Set([...Object.keys(local), ...Object.keys(rr)])) {
    const L = local[id], R = rr[id];
    if (R && (!L || (R.updatedAt || 0) > (L.updatedAt || 0))) { out[id] = R; pulled++; }
    else if (L && (!R || (L.updatedAt || 0) > (R.updatedAt || 0))) {
      out[id] = L.deleted ? (await del(id, L.updatedAt)).record : (await put(L)).record;
      pushed++;
    }
  }
  const mine = snapshotTimes(), theirs = remote.snapshots || {};
  for (const [id, at] of Object.entries(mine)) {
    if (!out[id] || out[id].deleted) continue;
    if (!theirs[id] || at > theirs[id]) {
      const snap = await getSnapshot(id);
      if (snap) { await putSnap(snap); theirs[id] = snap.at; }
    }
  }
  return { records: out, snapshots: theirs, pushed, pulled };
}

// The newest point list for a record: this browser's, or the server's if
// that's newer (and then keep a copy here).
export async function bestSnapshot(id, remoteAt) {
  const local = await getSnapshot(id);
  if (getKey() && remoteAt && (!local || remoteAt > (local.at || 0))) {
    try {
      const snap = await fetchSnapshot(id);
      if (snap) { await storeSnapshot(snap); return snap; }
    } catch { /* fall back to what's here */ }
  }
  return local;
}
