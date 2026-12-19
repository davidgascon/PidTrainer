/**
 * Job records sync.
 *
 * The Live tab's job records (project, notes, ticked points, facets) and
 * each controller's saved point list, kept on the server so they follow you
 * from laptop to phone to the office PC. Any EDE export can be rebuilt from
 * them anywhere.
 *
 * This is customer job data on a public website, so it's locked behind a
 * sync key set on the server (RECORDS_KEY). Without the key there's nothing
 * to read. With RECORDS_KEY unset the whole API is switched off.
 *
 * Storage, under DATA_DIR/records:
 *   index.json          every record, plus tombstones for deleted ones
 *   snap-<sha1>.json    one controller's full point list
 *
 * Sync is last-writer-wins on each record's updatedAt. A record deleted on
 * one device stays deleted everywhere because the delete is kept as a
 * tombstone with its own timestamp.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const MAX_RECORD = 512 * 1024;           // a record is notes and ticks: small
const MAX_SNAPSHOT = 8 * 1024 * 1024;    // a big PXC point list
const ID_RE = /^\d{1,7}:.{0,200}$/s;     // "<device instance>:<device name>"

export class RecordStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, "index.json");
    this.records = {};
    this.snapAt = {};                    // id -> snapshot timestamp
    this.writing = Promise.resolve();
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
        this.records = raw.records || {};
        this.snapAt = raw.snapAt || {};
      }
    } catch (err) {
      console.error("could not read job records, starting empty:", err.message);
      try { fs.renameSync(this.file, this.file + ".broken-" + Date.now()); } catch {}
      this.records = {}; this.snapAt = {};
    }
    return this;
  }

  // Serialised, atomic: temp file then rename.
  write(file, data) {
    this.writing = this.writing.then(async () => {
      const tmp = file + ".tmp";
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, file);
    }).catch((err) => console.error("job records write failed:", err.message));
    return this.writing;
  }
  saveIndex() { return this.write(this.file, JSON.stringify({ records: this.records, snapAt: this.snapAt })); }

  snapFile(id) { return path.join(this.dir, `snap-${crypto.createHash("sha1").update(id).digest("hex")}.json`); }

  list() { return { records: this.records, snapshots: this.snapAt }; }

  // Keep the newer copy. Returns what the server now holds.
  async put(id, record) {
    const cur = this.records[id];
    if (!cur || (record.updatedAt || 0) > (cur.updatedAt || 0)) {
      this.records[id] = record;
      await this.saveIndex();
    }
    return this.records[id];
  }

  async remove(id, at = Date.now()) {
    const cur = this.records[id];
    if (cur && (cur.updatedAt || 0) > at) return cur;      // edited since: keep it
    this.records[id] = { id, deleted: true, updatedAt: at };
    delete this.snapAt[id];
    await this.saveIndex();
    await fsp.rm(this.snapFile(id), { force: true });
    return this.records[id];
  }

  async getSnapshot(id) {
    if (!this.snapAt[id]) return null;
    try { return JSON.parse(await fsp.readFile(this.snapFile(id), "utf8")); } catch { return null; }
  }

  async putSnapshot(id, snap) {
    if ((this.snapAt[id] || 0) >= (snap.at || 0)) return false;
    await this.write(this.snapFile(id), JSON.stringify(snap));
    this.snapAt[id] = snap.at;
    await this.saveIndex();
    return true;
  }
}

/* ---------- validation ---------- */

export function validId(id) {
  return typeof id === "string" && ID_RE.test(id) && !/[\u0000-\u001f]/.test(id);
}

export function validRecord(id, r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return "record must be an object";
  if (r.id !== id) return "record id doesn't match";
  if (!Number.isFinite(r.updatedAt)) return "record needs updatedAt";
  if (r.deleted) return null;
  if (!r.device || !Number.isInteger(r.device.instance)) return "record needs a device";
  if (r.points != null && (typeof r.points !== "object" || Array.isArray(r.points))) return "points must be an object";
  if (Buffer.byteLength(JSON.stringify(r)) > MAX_RECORD) return "record too large";
  return null;
}

export function validSnapshot(id, s) {
  if (!s || typeof s !== "object" || !Array.isArray(s.points)) return "snapshot needs points";
  if (s.id !== id) return "snapshot id doesn't match";
  if (!Number.isFinite(s.at)) return "snapshot needs a timestamp";
  if (s.points.length > 50000) return "too many points";
  return null;
}

/* ---------- routes ---------- */

export function mountRecords(app, { express, dataDir, key, throttle }) {
  const store = new RecordStore(path.join(dataDir, "records")).load();
  const keyBuf = Buffer.from(String(key || ""));

  // Wrong keys are counted per address. Ten in ten minutes and that address
  // is shut out for the rest of the window.
  const misses = new Map();
  const MISS_LIMIT = 10, MISS_WINDOW = 10 * 60_000;
  const keyOk = (supplied) => {
    const a = Buffer.from(String(supplied ?? ""));
    if (a.length !== keyBuf.length) { crypto.timingSafeEqual(keyBuf, keyBuf); return false; }
    return crypto.timingSafeEqual(a, keyBuf);
  };
  const requireKey = (req, res, next) => {
    if (!keyBuf.length) return res.status(503).json({ error: "Job record sync isn't set up on this server. Set RECORDS_KEY." });
    const ip = req.ip || "unknown", now = Date.now();
    const m = misses.get(ip);
    if (m && now < m.reset && m.n >= MISS_LIMIT) return res.status(429).json({ error: "Too many wrong keys. Try again later." });
    if (!keyOk(req.get("x-records-key"))) {
      const cur = m && now < m.reset ? m : { n: 0, reset: now + MISS_WINDOW };
      cur.n += 1; misses.set(ip, cur);
      return res.status(403).json({ error: "That sync key isn't right." });
    }
    next();
  };
  setInterval(() => { const now = Date.now(); for (const [k, v] of misses) if (now > v.reset) misses.delete(k); }, 60_000).unref();

  const nocache = (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); };
  const big = express.json({ limit: "9mb" });
  const id = (req) => req.params.id;      // express has already decoded it
  const guard = [throttle("records", 240, 60_000), nocache, requireKey];

  app.post("/api/records/check", ...guard, (_req, res) => res.json({ ok: true }));

  app.get("/api/records", ...guard, (_req, res) => res.json(store.list()));

  app.put("/api/records/:id", ...guard, big, async (req, res) => {
    const rid = id(req);
    if (!validId(rid)) return res.status(400).json({ error: "bad record id" });
    const bad = validRecord(rid, req.body?.record);
    if (bad) return res.status(400).json({ error: bad });
    res.json({ record: await store.put(rid, req.body.record) });
  });

  app.delete("/api/records/:id", ...guard, async (req, res) => {
    const rid = id(req);
    if (!validId(rid)) return res.status(400).json({ error: "bad record id" });
    const at = Number(req.query.at) || Date.now();
    res.json({ record: await store.remove(rid, at) });
  });

  app.get("/api/records/:id/snapshot", ...guard, async (req, res) => {
    const rid = id(req);
    if (!validId(rid)) return res.status(400).json({ error: "bad record id" });
    const snap = await store.getSnapshot(rid);
    if (!snap) return res.status(404).json({ error: "no saved point list" });
    res.json({ snapshot: snap });
  });

  app.put("/api/records/:id/snapshot", ...guard, big, async (req, res) => {
    const rid = id(req);
    if (!validId(rid)) return res.status(400).json({ error: "bad record id" });
    const snap = req.body?.snapshot;
    const bad = validSnapshot(rid, snap);
    if (bad) return res.status(400).json({ error: bad });
    if (Buffer.byteLength(JSON.stringify(snap)) > MAX_SNAPSHOT) return res.status(413).json({ error: "point list too large" });
    res.json({ stored: await store.putSnapshot(rid, snap) });
  });

  return store;
}
