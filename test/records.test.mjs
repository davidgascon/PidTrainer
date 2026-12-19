/**
 * Job record sync API. Starts the real server with a sync key and a scratch
 * data dir, then talks to it over HTTP.
 *   npm run test:records
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "looplab-rec-"));
const KEY = "test-sync-key-0123456789";
const PORT = 3461;
const base = `http://127.0.0.1:${PORT}`;

const start = (env) => {
  const p = spawn(process.execPath, ["server/index.js"], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DIR, ADMIN_PIN: "1234", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stderr.on("data", (d) => { const s = String(d); if (!/RECORDS_KEY|ADMIN_PIN/.test(s)) process.stderr.write(s); });
  return p;
};
let proc = start({ RECORDS_KEY: KEY });

const out = [];
const check = (n, ok, extra = "") => out.push(`${ok ? "pass" : "FAIL"}  ${n}${ok ? "" : "  <- " + extra}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function ready() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + "/healthz")).ok) return; } catch {}
    await wait(100);
  }
  throw new Error("server never came up");
}
const req = (method, p, body, key = KEY) => fetch(base + p, {
  method,
  headers: { "content-type": "application/json", ...(key ? { "x-records-key": key } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const enc = encodeURIComponent;

try {
  await ready();
  const id = "2001:PXC/AHU-3 #1";
  const rec = (at, extra = {}) => ({ id, project: "Salmon Creek", notes: "n", device: { instance: 2001, name: "PXC/AHU-3 #1" }, points: { "2:11": { checked: true } }, updatedAt: at, ...extra });

  let r = await req("GET", "/api/records", null, null);
  check("no key, no records", r.status === 403);
  r = await req("GET", "/api/records", null, "wrong-key-wrong-key-xxxx");
  check("wrong key refused", r.status === 403);
  r = await req("POST", "/api/records/check");
  check("right key accepted", r.status === 200 && (await r.json()).ok === true);
  check("responses aren't cached", r.headers.get("cache-control") === "no-store");

  r = await req("PUT", `/api/records/${enc(id)}`, { record: rec(1000) });
  check("save a record (id with slash and hash)", r.status === 200 && (await r.json()).record.updatedAt === 1000);
  r = await req("PUT", `/api/records/${enc(id)}`, { record: rec(500, { notes: "older" }) });
  check("an older copy doesn't overwrite", (await r.json()).record.notes === "n");
  r = await req("PUT", `/api/records/${enc(id)}`, { record: rec(2000, { notes: "newer" }) });
  check("a newer copy does", (await r.json()).record.notes === "newer");
  r = await req("PUT", `/api/records/${enc(id)}`, { record: { ...rec(3000), id: "9:x" } });
  check("mismatched id rejected", r.status === 400);
  r = await req("PUT", `/api/records/${enc("../../etc/passwd")}`, { record: rec(3000) });
  check("path tricks rejected", r.status === 400 || r.status === 404);

  const pts = Array.from({ length: 3000 }, (_, i) => ({ type: 2, instance: i, name: `AHU3.SPARE.${i}`, description: "spare point for testing", units: 95 }));
  r = await req("PUT", `/api/records/${enc(id)}/snapshot`, { snapshot: { id, at: 5000, points: pts } });
  check("a 3,000-point list is stored", r.status === 200 && (await r.json()).stored === true);
  r = await req("PUT", `/api/records/${enc(id)}/snapshot`, { snapshot: { id, at: 4000, points: [] } });
  check("an older point list is ignored", (await r.json()).stored === false);
  r = await req("GET", `/api/records/${enc(id)}/snapshot`);
  const snap = (await r.json()).snapshot;
  check("point list comes back", snap && snap.points.length === 3000 && snap.at === 5000);

  r = await req("GET", "/api/records");
  let list = await r.json();
  check("list has records and snapshot times", list.records[id]?.notes === "newer" && list.snapshots[id] === 5000);

  // survives a restart
  proc.kill(); await wait(300);
  proc = start({ RECORDS_KEY: KEY }); await ready();
  list = await (await req("GET", "/api/records")).json();
  check("records survive a restart", list.records[id]?.notes === "newer" && list.snapshots[id] === 5000);

  r = await req("DELETE", `/api/records/${enc(id)}?at=1500`);
  check("a delete older than the last edit is ignored", (await r.json()).record.deleted !== true);
  r = await req("DELETE", `/api/records/${enc(id)}?at=9000`);
  check("delete leaves a tombstone", (await r.json()).record.deleted === true);
  r = await req("GET", `/api/records/${enc(id)}/snapshot`);
  check("its point list goes too", r.status === 404);
  r = await req("PUT", `/api/records/${enc(id)}`, { record: rec(8000) });
  check("a stale device can't resurrect it", (await r.json()).record.deleted === true);

  r = await fetch(base + "/api/score", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challenge: "duct-static", name: "x".repeat(20000), seconds: 100 }) });
  check("other routes keep the small body limit", r.status === 413);

  for (let i = 0; i < 12; i++) await req("GET", "/api/records", null, `bad-${i}-xxxxxxxxxxxxxxx`);
  r = await req("GET", "/api/records");
  check("repeated wrong keys lock the address out", r.status === 429);

  proc.kill(); await wait(300);
  proc = start({ RECORDS_KEY: "" }); await ready();
  r = await req("GET", "/api/records");
  check("no RECORDS_KEY, sync off", r.status === 503);
} catch (e) {
  out.push(`FAIL  test harness error: ${e.stack}`);
} finally {
  proc.kill();
  fs.rmSync(DIR, { recursive: true, force: true });
}

console.log(out.join("\n"));
const failed = out.filter((s) => s.startsWith("FAIL")).length;
console.log(`\n${out.length - failed}/${out.length} passed`);
process.exit(failed ? 1 : 0);
