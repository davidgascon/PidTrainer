import React, { useState, useEffect, useRef, useCallback } from "react";
import JobRecord, { FacetEditor } from "./JobRecord.jsx";
import {
  recordName,
  loadRecords, saveRecords, trimRecord, mergeRecords, recordId, pointKey, buildEdeFiles, buildNotes, download, safeName,
  applyFacets, formatValue, facetKey, listProp, withFacet,
  mergePoints, getSnapshot, putSnapshot, deleteSnapshot, allSnapshots, restoreSnapshots,
} from "./ede.js";
import { getKey, setKey, checkKey, sync, bestSnapshot } from "./cloud.js";

/* ============================================================
   LIVE — tune a real controller through the Loop Lab Bridge

   A web page can't speak BACnet/IP (it's UDP, and browsers don't do UDP),
   so a small helper runs on the laptop and this page drives it over
   http://127.0.0.1:47900. The flow is: find the bridge, bind it to a spare
   address on the job-site network, scan, pick a controller, map its points
   to setpoint / measurement / output / tuning constants, then watch the
   loop and, if writes are switched on, change the tuning.
   ============================================================ */

const BRIDGE = "http://127.0.0.1:47900";
const DOWNLOAD = "https://github.com/davidgascon/pidtrainer/releases/download/bridge-latest/LoopLabBridge.exe";
const POLL_MS = 2000;
const BRIDGE_WANTED = "1.1.0";   // descriptions, binary points, device details
const older = (a, b) => {
  const x = String(a || "0").split(".").map(Number), y = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
};
const KEEP_S = 7200;

// BACnet property ids the page needs to know about
const P = { pv: 85, setpoint: 108, cv: 21, kp: 93, ki: 49, kd: 26 };

// What each role is, per controller flavour. The last field says which
// property to use when the point picked is a BACnet Loop object.
const ROLES = {
  siemens: [
    { id: "sp", label: "Setpoint", write: true, loopProp: P.setpoint },
    { id: "cv", label: "Controlled variable", hint: "the measurement", write: false, loopProp: P.cv },
    { id: "out", label: "Output", hint: "optional, for the trend", write: false, loopProp: P.pv },
    { id: "k", label: "Gain", hint: "K", write: true, loopProp: P.kp },
    { id: "tn", label: "Tn", hint: "integral action time", write: true, loopProp: P.ki },
  ],
  generic: [
    { id: "sp", label: "Setpoint", write: true, loopProp: P.setpoint },
    { id: "cv", label: "Controlled variable", hint: "the measurement", write: false, loopProp: P.cv },
    { id: "out", label: "Output", hint: "optional, for the trend", write: false, loopProp: P.pv },
    { id: "pb", label: "Proportional band", write: true, loopProp: null },
    { id: "ti", label: "Integral time", write: true, loopProp: P.ki },
    { id: "td", label: "Derivative time", write: true, loopProp: P.kd },
  ],
};

async function bridge(path, body, { timeout = 30000 } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const opts = body === undefined
      ? { cache: "no-store", signal: ctl.signal }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal };
    const r = await fetch(BRIDGE + path, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `the bridge answered ${r.status}`);
    return j;
  } catch (e) {
    if (e.name === "AbortError") throw new Error("The bridge took too long to answer.");
    throw e;
  } finally {
    clearTimeout(t);
  }
}

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode, fine */ } },
};

const PROP_NAMES = { 108: "setpoint", 21: "controlled variable", 93: "proportional constant", 49: "integral constant", 26: "derivative constant" };
const label = (pt) => (pt ? `${pt.short}-${pt.instance}${pt.property !== P.pv ? ` · ${PROP_NAMES[pt.property] || `property ${pt.property}`}` : ""}` : "");
const same = (a, b) => Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(a));

/* ------------------------------------------------------------ */

export default function LiveLoop({ ui, version }) {
  const { C, FONT_D, btn, btnSm, Modal, Chart } = ui;
  const card = { background: C.chassis, border: `1px solid ${C.chassisDark}`, borderRadius: 5, padding: 14, marginTop: 10 };
  const h2 = { fontFamily: FONT_D, fontSize: 20, fontWeight: 700 };
  const small = { fontSize: 12, color: C.label, lineHeight: 1.5 };
  const input = { padding: "8px 10px", fontSize: 15, fontFamily: FONT_D, borderRadius: 4, border: `1px solid ${C.bezelLight}`, background: C.paper, color: C.ink, minWidth: 0 };

  /* ---------- bridge connection ---------- */
  const [status, setStatus] = useState(null);         // last /status
  const [link, setLink] = useState("checking");       // checking | missing | ok
  const [ip, setIp] = useState("");
  const [port, setPort] = useState("47808");
  const [inst, setInst] = useState("4194000");
  const [bbmd, setBbmd] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(null);             // what we're waiting on
  const [err, setErr] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const s = await bridge("/status", undefined, { timeout: 3000 });
      setStatus(s); setLink("ok");
      return s;
    } catch {
      setLink("missing"); setStatus(null);
      return null;
    }
  }, []);

  // Keep looking for the bridge until it shows up, then stop nagging it.
  useEffect(() => {
    let alive = true, t;
    const go = async () => {
      const s = await refresh();
      if (!alive) return;
      if (s) {
        setIp((cur) => cur || s.ip || s.saved?.ip || "");
        setInst(String(s.deviceInstance ?? 4194000));
        if (s.port) setPort(String(s.port));
        if (s.bbmd) { setBbmd(s.bbmd); setAdvanced(true); }
      }
      t = setTimeout(go, s ? 15000 : 3000);
    };
    go();
    return () => { alive = false; clearTimeout(t); };
  }, [refresh]);

  const doBind = async () => {
    setBusy("bind"); setErr(null);
    try {
      await bridge("/bind", { ip, port: Number(port) || 47808, deviceInstance: Number(inst), bbmd: bbmd.trim() || null });
      await refresh();
    } catch (e) { setErr(e.message); }
    setBusy(null);
  };

  /* ---------- scanning ---------- */
  const [devices, setDevices] = useState([]);
  const [target, setTarget] = useState("");
  const [lo, setLo] = useState("");
  const [hi, setHi] = useState("");
  const [scanned, setScanned] = useState(false);

  const doScan = async () => {
    setBusy("scan"); setErr(null);
    try {
      const r = await bridge("/scan", { seconds: 3, target: target.trim() || undefined, low: lo || undefined, high: hi || undefined });
      setDevices((prev) => {
        const m = new Map(prev.map((d) => [d.instance, d]));
        for (const d of r.devices) m.set(d.instance, d);
        return [...m.values()].sort((a, b) => a.instance - b.instance);
      });
      setScanned(true);
    } catch (e) { setErr(e.message); }
    setBusy(null);
  };

  /* ---------- device and points ---------- */
  const [dev, setDev] = useState(null);
  const [points, setPoints] = useState(null);
  const [total, setTotal] = useState(0);
  // Siemens first: that is what most of the field work here is on.
  const [flavour, setFlavour] = useState("siemens");
  const [map, setMap] = useState({});
  const [picking, setPicking] = useState(null);       // role id being picked
  const [filter, setFilter] = useState("");

  const roles = ROLES[flavour];

  const openDevice = async (d) => {
    setDev(d); setPoints(null); setErr(null); setBusy("points"); setDevInfo(null);
    const saved = store.get(`looplab.live.${d.instance}`);
    setMap(saved?.map || {});
    if (saved?.flavour) setFlavour(saved.flavour);
    resetLive();
    try {
      const r = await bridge("/objects", { device: d.instance }, { timeout: 120000 });
      setPoints(r.objects); setTotal(r.total);
      if (r.device) setDevInfo(r.device);
    } catch (e) { setErr(e.message); }
    setBusy(null);
  };

  useEffect(() => {
    if (dev) store.set(`looplab.live.${dev.instance}`, { flavour, map });
  }, [dev, flavour, map]);

  const choose = (role, pt) => {
    const r = ROLES[flavour].find((x) => x.id === role);
    const property = pt.type === 12 ? (r.loopProp ?? P.pv) : P.pv;
    setMap((m) => ({ ...m, [role]: { type: pt.type, instance: pt.instance, property, name: pt.name, short: pt.short, units: pt.unitsText } }));
    setPicking(null); setFilter("");
    resetLive();
  };

  // A BACnet Loop object holds setpoint, measurement, output and constants
  // together. Offer to map the lot from one pick.
  const fillFromLoop = (pt) => {
    const m = {};
    for (const r of ROLES[flavour]) {
      if (r.loopProp == null) continue;
      m[r.id] = { type: 12, instance: pt.instance, property: r.loopProp, name: pt.name, short: "LOOP", units: r.id === "out" ? "%" : r.id === "sp" || r.id === "cv" ? pt.unitsText : "" };
    }
    setMap(m); setPicking(null); setFilter(""); resetLive();
  };

  /* ---------- live values ---------- */
  const [vals, setVals] = useState({});
  const [hist, setHist] = useState([]);
  const [stale, setStale] = useState(null);
  const [originals, setOriginals] = useState({});
  const [commandable, setCommandable] = useState({});
  const [written, setWritten] = useState({});
  const [writes, setWrites] = useState(false);
  const [priority, setPriority] = useState(8);
  const [drafts, setDrafts] = useState({});
  const [confirm, setConfirm] = useState(null);
  const [notice, setNotice] = useState(null);
  const [span, setSpan] = useState(300);

  /* ---------- job records ---------- */
  const [records, setRecords] = useState(() => loadRecords());
  const [devInfo, setDevInfo] = useState(null);
  const [author, setAuthorState] = useState(() => store.get("looplab.author") || "");
  const [viewing, setViewing] = useState(null);       // record id opened offline
  const [viewPoints, setViewPoints] = useState(null); // its saved full point list
  const openRecord = async (id) => {
    setViewing(id); setViewPoints(null);
    const snap = await bestSnapshot(id, remoteSnaps[id]);
    setViewPoints(snap && Array.isArray(snap.points) ? snap.points : null);
  };
  const [deleting, setDeleting] = useState(null);
  const setAuthor = (a) => { setAuthorState(a); store.set("looplab.author", a); };

  /* ---------- sync with the server ---------- */
  const [syncKey, setSyncKey] = useState(() => getKey());
  const [keyDraft, setKeyDraft] = useState("");
  const [syncing, setSyncing] = useState({ busy: false, at: null, error: null });
  const [remoteSnaps, setRemoteSnaps] = useState({});
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const syncTimer = useRef(null);
  const syncBusy = useRef(false);

  const doSync = useCallback(async () => {
    if (!getKey() || syncBusy.current) return;
    syncBusy.current = true;
    setSyncing((x) => ({ ...x, busy: true }));
    try {
      const res = await sync(recordsRef.current);
      // Edits made while the sync was running win over what it brought back.
      setRecords((cur) => {
        const out = { ...cur };
        for (const [id, r] of Object.entries(res.records)) if (!cur[id] || (r.updatedAt || 0) >= (cur[id].updatedAt || 0)) out[id] = r;
        saveRecords(out);
        return out;
      });
      setRemoteSnaps(res.snapshots);
      setSyncing({ busy: false, at: Date.now(), error: null });
    } catch (e) {
      setSyncing({ busy: false, at: null, error: e.message });
    }
    syncBusy.current = false;
  }, []);
  function scheduleSync() {
    if (!getKey()) return;
    clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(doSync, 2000);
  }
  useEffect(() => {
    if (!syncKey) return;
    doSync();
    const t = setInterval(doSync, 120_000);
    const onFocus = () => doSync();
    window.addEventListener("focus", onFocus);
    return () => { clearInterval(t); window.removeEventListener("focus", onFocus); clearTimeout(syncTimer.current); };
  }, [syncKey, doSync]);

  const connectSync = async () => {
    const k = keyDraft.trim();
    if (!k) return;
    setSyncing({ busy: true, at: null, error: null });
    try {
      await checkKey(k);
      setKey(k); setSyncKey(k); setKeyDraft("");
    } catch (e) {
      setSyncing({ busy: false, at: null, error: e.message });
    }
  };
  const disconnectSync = () => { setKey(""); setSyncKey(""); setSyncing({ busy: false, at: null, error: null }); setRemoteSnaps({}); };

  const blankRecord = (device) => ({
    id: recordId(device), project: store.get("looplab.project") || "", notes: "", points: {}, device, createdAt: Date.now(),
  });
  // Records are only written once there's something in them: opening a
  // controller to look around doesn't leave a record behind.
  const updateRecord = useCallback((id, fn, device) => {
    setRecords((all) => {
      const base = all[id] && !all[id].deleted ? all[id] : blankRecord(device);
      const r = fn(base);
      const next = trimRecord({ ...r, device: device ? { ...r.device, ...device } : r.device, updatedAt: Date.now() });
      if (next.project) store.set("looplab.project", next.project);
      const out = { ...all, [id]: next };
      saveRecords(out);
      return out;
    });
    scheduleSync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const liveDevice = dev ? { ...dev, ...(devInfo || {}), name: devInfo?.name || dev.name } : null;
  const liveId = dev ? recordId(dev) : null;
  const liveRecord = dev ? (records[liveId] && !records[liveId].deleted ? records[liveId] : blankRecord(liveDevice)) : null;

  // Facets (units label and decimals) for a mapped role, from the job record
  const [facetRole, setFacetRole] = useState(null);
  const roleKey = (role) => (map[role] ? facetKey(map[role].type, map[role].instance, map[role].property) : null);
  const roleLook = (role) => applyFacets(liveRecord?.facets?.[roleKey(role)], map[role]?.units);
  const fmtRole = (role, v) => formatValue(v, roleLook(role).decimals);
  const t0 = useRef(null);

  function resetLive() {
    setVals({}); setHist([]); setOriginals({}); setCommandable({}); setWritten({});
    setWrites(false); setDrafts({}); setNotice(null); setStale(null);
    t0.current = null;
  }

  const mapped = roles.filter((r) => map[r.id]);
  const mapKey = JSON.stringify(mapped.map((r) => [r.id, map[r.id].type, map[r.id].instance, map[r.id].property]));

  // Keep the controller's full point list with its record, so the full EDE
  // and re-ticking still work later, away from the site.
  const hasRecord = !!(liveId && records[liveId] && !records[liveId].deleted);
  useEffect(() => {
    if (dev && points && hasRecord) putSnapshot(liveId, points).then(scheduleSync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, hasRecord]);

  // Anything you map for tuning is a point you used: tick it in the record.
  useEffect(() => {
    if (!dev || !points || !mapped.length) return;
    const want = mapped.map((r) => points.find((p) => p.type === map[r.id].type && p.instance === map[r.id].instance)).filter(Boolean);
    const rec = records[liveId];
    const missing = want.filter((p) => !rec?.points?.[pointKey(p)]?.checked);
    if (!missing.length) return;
    updateRecord(liveId, (r) => {
      const pts = { ...r.points };
      for (const p of missing) pts[pointKey(p)] = { notes: "", ...(pts[pointKey(p)] || {}), type: p.type, instance: p.instance, short: p.short, name: p.name, description: p.description || "", units: p.units ?? null, unitsText: p.unitsText || "", settable: !!p.settable, checked: true };
      return { ...r, points: pts };
    }, liveDevice);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dev, points, mapKey]);

  useEffect(() => {
    if (!dev || !mapped.length) return;
    let alive = true, t, inflight = false;
    const tick = async () => {
      if (inflight) return;
      inflight = true;
      try {
        const r = await bridge("/read", { device: dev.instance, points: mapped.map((x) => map[x.id]) }, { timeout: 10000 });
        if (!alive) return;
        const next = {};
        mapped.forEach((x, i) => { next[x.id] = r.values[i]; });
        setVals(next); setStale(null);
        setOriginals((o) => {
          const n = { ...o };
          for (const x of mapped) if (!(x.id in n) && next[x.id] && !next[x.id].error) n[x.id] = next[x.id];
          return n;
        });
        const sp = next.sp?.value, cv = next.cv?.value, out = next.out?.value;
        if (typeof cv === "number") {
          if (t0.current == null) t0.current = r.at || Date.now();
          const t = ((r.at || Date.now()) - t0.current) / 1000;
          setHist((h) => {
            const n = [...h, { t, pv: cv, sp: typeof sp === "number" ? sp : cv, u: typeof out === "number" ? Math.max(0, Math.min(100, out)) : 0 }];
            while (n.length && n[0].t < t - KEEP_S) n.shift();
            return n;
          });
        }
      } catch (e) {
        if (alive) setStale(e.message);
      } finally { inflight = false; }
    };
    tick();
    t = setInterval(tick, POLL_MS);
    return () => { alive = false; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dev, mapKey]);

  // Commandable points take writes at a priority and are put back by
  // relinquishing; plain ones are put back by writing the old value.
  useEffect(() => {
    if (!dev) return;
    const w = roles.filter((r) => r.write && map[r.id]);
    if (!w.length) return;
    let alive = true;
    bridge("/commandable", { device: dev.instance, points: w.map((r) => map[r.id]) })
      .then((r) => { if (alive) setCommandable(Object.fromEntries(w.map((x, i) => [x.id, r.commandable[i]]))); })
      .catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dev, mapKey]);

  const doWrite = async ({ role, value, restore }) => {
    const pt = map[role];
    const cmd = !!commandable[role];
    setBusy("write"); setNotice(null);
    try {
      let body;
      if (restore) {
        const w = written[role];
        body = w.commandable
          ? { device: dev.instance, ...pt, value: null, priority: w.priority }
          : { device: dev.instance, ...pt, value: originals[role].value, tag: originals[role].tag };
      } else {
        body = { device: dev.instance, ...pt, value, tag: vals[role]?.tag ?? originals[role]?.tag, priority: cmd ? priority : undefined };
      }
      const r = await bridge("/write", body);
      if (restore) setWritten((w) => { const n = { ...w }; delete n[role]; return n; });
      else setWritten((w) => ({ ...w, [role]: w[role] || { commandable: cmd, priority: cmd ? priority : null } }));
      const want = restore ? originals[role].value : value;
      if (typeof r.readBack === "number" && !(restore && written[role]?.commandable) && !same(r.readBack, want)) {
        setNotice({ bad: true, text: `Wrote ${want} but the controller now reads ${fmtRole(role, r.readBack)}. Something with a higher priority, or the program, may be driving this point.` });
      } else {
        setNotice({ bad: false, text: restore ? `${roles.find((x) => x.id === role).label} put back to ${fmtRole(role, r.readBack)}.` : `${roles.find((x) => x.id === role).label} is now ${fmtRole(role, r.readBack)}.` });
      }
      setDrafts((d) => ({ ...d, [role]: "" }));
    } catch (e) {
      setNotice({ bad: true, text: e.message });
    }
    setBusy(null); setConfirm(null);
  };

  const restoreAll = async () => {
    for (const role of Object.keys(written)) {
      // eslint-disable-next-line no-await-in-loop
      await doWrite({ role, restore: true });
    }
  };

  /* ---------- saved records, grouped by project ---------- */
  const fileRef = useRef(null);
  const restore = (file) => {
    if (!file) return;
    const fr = new FileReader();
    fr.onload = () => {
      try {
        const data = JSON.parse(String(fr.result));
        const incoming = data.records || data;
        setRecords((all) => { const out = mergeRecords(all, incoming); saveRecords(out); return out; });
        restoreSnapshots(data.snapshots).then(scheduleSync);
        setNotice({ bad: false, text: `Restored ${Object.keys(incoming).length} record${Object.keys(incoming).length === 1 ? "" : "s"}.` });
      } catch { setErr("That file isn't a Loop Lab records backup."); }
    };
    fr.readAsText(file);
  };
  const ticked = (r) => Object.values(r.points || {}).filter((p) => p.checked);
  // A record set up for another job from this one, with its point list.
  const recordExists = (id) => !!(records[id] && !records[id].deleted);
  const copyRecord = (rec, pointList) => {
    updateRecord(rec.id, () => rec, rec.device);
    if (pointList && pointList.length) putSnapshot(rec.id, pointList).then(scheduleSync);
  };
  // Used points come from the record; the full list from each controller's
  // saved snapshot, with the used ones marked.
  const projectEde = async (proj, list, full) => {
    const devices = [];
    for (const r of list) {
      const snap = full ? await getSnapshot(r.id) : null;
      devices.push({ device: r.device, label: r.label, notes: r.notes, facets: r.facets, points: full ? mergePoints(snap?.points || [], r) : ticked(r) });
    }
    const { ede, states } = buildEdeFiles({ project: proj, author, devices, markUsed: full });
    download(`${safeName(proj)}_EDE_${full ? "full" : "used"}.csv`, ede);
    if (states) setTimeout(() => download(`${safeName(proj)}_EDE_${full ? "full" : "used"}_StateTexts.csv`, states), 400);
  };
  const backup = async () => {
    const snapshots = (await allSnapshots()).filter((x) => x && records[x.id]);
    download(`looplab-records-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ app: "Loop Lab", version: 2, records, snapshots }), "application/json");
  };

  // Plain function, not a component: defined inside LiveLoop, a component
  // would remount on every poll.
  function savedRecords() {
    const list = Object.values(records).filter((r) => r && r.device && !r.deleted).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const projects = [...new Set(list.map((r) => r.project || ""))];
    return (
      <div style={card}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div style={h2}>Saved job records</div>
          <div style={{ display: "flex", gap: 6 }}>
            <button onClick={backup}
              style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Back up</button>
            <button onClick={() => fileRef.current && fileRef.current.click()} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Restore</button>
            <input ref={fileRef} type="file" accept=".json,application/json" style={{ display: "none" }}
              onChange={(e) => { restore(e.target.files[0]); e.target.value = ""; }} />
          </div>
        </div>
        <div style={{ marginTop: 8, padding: "9px 11px", borderRadius: 4, background: syncKey && !syncing.error ? C.paper : C.chassis, border: `1px solid ${C.chassisDark}` }}>
          {syncKey ? (
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: 12.5, lineHeight: 1.45, flex: "1 1 200px", color: syncing.error ? C.fault : C.ink }}>
                {syncing.error
                  ? `Sync problem: ${syncing.error}`
                  : syncing.busy ? "Syncing with the Loop Lab server…"
                  : syncing.at ? `Saved to the Loop Lab server · synced ${new Date(syncing.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Open the Live tab anywhere with the same key to see these.`
                  : "Connected to the Loop Lab server."}
              </span>
              <button disabled={syncing.busy} onClick={doSync} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Sync now</button>
              <button onClick={disconnectSync} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Disconnect</button>
            </div>
          ) : (
            <>
              <div style={{ fontSize: 12.5, lineHeight: 1.45 }}>
                Records are only in this browser. Enter the sync key to save them to the Loop Lab server and get them on any device.
              </div>
              <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                <input type="password" value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)} placeholder="Sync key" aria-label="Sync key"
                  autoComplete="current-password" onKeyDown={(e) => { if (e.key === "Enter") connectSync(); }}
                  style={{ padding: "7px 9px", fontSize: 14, borderRadius: 4, border: `1px solid ${C.bezelLight}`, background: C.paper, color: C.ink, flex: 1, minWidth: 0 }} />
                <button disabled={!keyDraft.trim() || syncing.busy} onClick={connectSync} style={{ ...btn(true), padding: "6px 14px", fontSize: 14 }}>
                  {syncing.busy ? "Checking…" : "Connect"}
                </button>
              </div>
              {syncing.error && <div style={{ fontSize: 12, color: C.fault, marginTop: 5 }}>{syncing.error}</div>}
            </>
          )}
        </div>
        {!list.length && (
          <div style={{ ...small, marginTop: 10 }}>
            No saved jobs yet. Open a controller above, give it a project name or tick some points, and it's saved.
          </div>
        )}
        {projects.map((proj) => {
          const rs = list.filter((r) => (r.project || "") === proj);
          const n = rs.reduce((a, r) => a + ticked(r).length, 0);
          return (
            <div key={proj || "_"} style={{ marginTop: 12, borderTop: `1px solid ${C.chassisDark}`, paddingTop: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div style={{ fontFamily: FONT_D, fontSize: 18, fontWeight: 700 }}>
                  {proj || "No project name"}<span style={{ fontFamily: "inherit", fontSize: 12, fontWeight: 400, color: C.label }}> · {rs.length} controller{rs.length === 1 ? "" : "s"}</span>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button disabled={!n} onClick={() => projectEde(proj || "Loop Lab export", rs, false)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>
                    EDE · used
                  </button>
                  <button onClick={() => projectEde(proj || "Loop Lab export", rs, true)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>
                    EDE · full
                  </button>
                  <button onClick={() => download(`${safeName(proj || "loop-lab")}_notes.txt`, buildNotes(rs), "text/plain")} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Notes</button>
                </div>
              </div>
              {rs.map((r) => (
                <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6, padding: "7px 9px", background: C.paper, borderRadius: 4, border: `1px solid ${C.chassisDark}` }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600, overflowWrap: "anywhere" }}>
                      {recordName(r)}{r.label && r.device.name && r.label.trim() !== r.device.name ? <span style={{ fontWeight: 400, color: C.label }}> · {r.device.name}</span> : null}
                    </div>
                    <div style={{ fontSize: 11.5, color: C.label }}>
                      {r.device.instance} · {r.device.ip} · {ticked(r).length} ticked · {r.updatedAt ? new Date(r.updatedAt).toLocaleDateString() : ""}
                    </div>
                  </div>
                  <button onClick={() => openRecord(r.id)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Open</button>
                  {deleting === r.id ? (
                    <button onClick={() => { setRecords((all) => { const o = { ...all, [r.id]: { id: r.id, deleted: true, updatedAt: Date.now() } }; saveRecords(o); return o; }); deleteSnapshot(r.id); setDeleting(null); scheduleSync(); }}
                      style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13, background: C.fault, color: "#fff" }}>Delete?</button>
                  ) : (
                    <button onClick={() => setDeleting(r.id)} aria-label="Delete record" style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>✕</button>
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    );
  }

  /* ---------- render ---------- */
  const bound = status?.bound;
  const ifaces = status?.interfaces || [];
  const cvLook = map.cv ? roleLook("cv") : map.sp ? roleLook("sp") : { unitsText: "", decimals: null };
  const unit = cvLook.unitsText;
  const spNow = vals.sp?.value;
  const band = /°F/.test(unit) ? 0.5 : /°C/.test(unit) ? 0.3 : unit === "%" ? 2 : Math.max(0.05, Math.abs(spNow || 1) * 0.02);
  const pseudo = {
    io: { pv: map.cv?.name || "measured", out: map.out?.name || "output", unit, dec: cvLook.decimals ?? 1, color: C.valve },
    sp: { band },
  };

  const shown = points
    ? points.filter((p) => p.numeric !== false).filter((p) => !filter || `${p.name} ${p.short}-${p.instance}`.toLowerCase().includes(filter.toLowerCase()))
    : [];

  return (
    <div className="lab-shell">
      <div style={{ background: C.bezel, borderRadius: 5, padding: "12px 14px" }}>
        <div style={{ fontFamily: FONT_D, fontSize: 12.5, color: C.gridBold, letterSpacing: 1.6, fontWeight: 600 }}>LIVE · BACNET/IP</div>
        <div style={{ fontFamily: FONT_D, fontSize: 25, fontWeight: 700, color: C.paper, lineHeight: 1.05, marginTop: 2 }}>
          {dev ? ((liveRecord?.label || "").trim() || dev.name || `Device ${dev.instance}`) : "Tune a real controller"}
        </div>
        <div style={{ color: C.chassis, fontSize: 12.5, lineHeight: 1.5, marginTop: 4 }}>
          {dev
            ? `Device ${dev.instance} · ${dev.ip}${dev.network != null ? ` · network ${dev.network} mac ${dev.mac}` : ""}${dev.vendor ? ` · ${dev.vendor}` : ""}`
            : "Plug into the job-site network, run the Loop Lab Bridge on this laptop, and pick a controller."}
        </div>
      </div>

      {err && (
        <div style={{ ...card, background: C.fault, color: "#fff", borderColor: C.fault, fontSize: 13, lineHeight: 1.5 }}>
          {err}
          <button onClick={() => setErr(null)} style={{ ...btn(false), color: "#fff", borderColor: "#fff", padding: "4px 10px", fontSize: 13, marginLeft: 10 }}>OK</button>
        </div>
      )}

      <div className="lab-grid">
        <div className="lab-col">

          {/* 1 — bridge */}
          <div style={card}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div style={h2}>1 · Loop Lab Bridge</div>
              <span style={{ fontFamily: FONT_D, fontWeight: 700, fontSize: 14, color: link === "ok" ? C.ok : link === "missing" ? C.fault : C.label }}>
                {link === "ok" ? `connected · v${status.version}` : link === "missing" ? "not running" : "looking…"}
              </span>
            </div>
            {link === "ok" && older(status.version, BRIDGE_WANTED) && (
              <div style={{ ...small, marginTop: 6, padding: "7px 9px", background: C.amber, color: "#241a05", borderRadius: 4 }}>
                There's a newer bridge. It adds point descriptions, binary and multi-state points and device details for EDE exports.{" "}
                <a href={DOWNLOAD} style={{ color: "#241a05", fontWeight: 600 }}>Download it</a>, close the old window and run the new one.
              </div>
            )}

            {link === "missing" && (
              <div style={{ ...small, marginTop: 6 }}>
                The bridge is the small program that does the BACnet talking. Browsers can't send BACnet/IP themselves.
                <ol style={{ margin: "8px 0 0", paddingLeft: 18 }}>
                  <li>Download it and double-click it. No install. If Windows SmartScreen objects, choose More info → Run anyway.</li>
                  <li>Leave its window open. This page finds it on its own.</li>
                  <li>If Chrome asks to let this site reach devices on your local network, allow it.</li>
                </ol>
                <a href={DOWNLOAD} style={{ ...btn(true), display: "inline-block", textDecoration: "none", marginTop: 10 }}>Download LoopLabBridge.exe</a>
              </div>
            )}

            {link === "ok" && (
              <div style={{ marginTop: 8 }}>
                <div style={small}>
                  {bound
                    ? <>Bound to <strong>{status.ip}:{status.port}</strong>, broadcasting to {status.broadcast}{status.bbmd ? `, registered with BBMD ${status.bbmd}` : ""}.</>
                    : "Pick the address the bridge should use. Use a spare one so Desigo, ABT or Workbench can keep theirs."}
                </div>
                <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                  <select value={ip} onChange={(e) => setIp(e.target.value)} aria-label="Network address" style={{ ...input, flex: "1 1 200px" }}>
                    <option value="">Choose an address…</option>
                    {ifaces.map((a) => <option key={a.address} value={a.address}>{a.address} — {a.name}</option>)}
                    {ip && !ifaces.some((a) => a.address === ip) && <option value={ip}>{ip} (not on this computer now)</option>}
                  </select>
                  <button disabled={!ip || busy === "bind"} onClick={doBind} style={{ ...btn(!bound), flex: "0 0 auto" }}>
                    {busy === "bind" ? "Binding…" : bound && status.ip === ip ? "Rebind" : "Bind"}
                  </button>
                </div>
                <button onClick={() => setAdvanced((a) => !a)} style={{ background: "none", border: "none", color: C.chw, fontSize: 12, padding: "8px 0 0", cursor: "pointer" }}>
                  {advanced ? "Hide" : "Show"} port, device instance and BBMD
                </button>
                {advanced && (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, marginTop: 6 }}>
                    <label style={small}>UDP port<input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" style={{ ...input, width: "100%" }} /></label>
                    <label style={small}>Bridge device instance<input value={inst} onChange={(e) => setInst(e.target.value)} inputMode="numeric" style={{ ...input, width: "100%" }} /></label>
                    <label style={{ ...small, gridColumn: "1 / -1" }}>BBMD, to work from another subnet (ip or ip:port)
                      <input value={bbmd} onChange={(e) => setBbmd(e.target.value)} placeholder="blank on the same subnet" style={{ ...input, width: "100%" }} />
                    </label>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 2 — scan */}
          {bound && (
            <div style={card}>
              <div style={h2}>2 · Find the controller</div>
              <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="Whole network, or one IP" aria-label="Scan one IP" style={{ ...input, flex: "2 1 150px" }} />
                <input value={lo} onChange={(e) => setLo(e.target.value)} placeholder="From inst." inputMode="numeric" aria-label="Lowest instance" style={{ ...input, flex: "1 1 70px", width: 80 }} />
                <input value={hi} onChange={(e) => setHi(e.target.value)} placeholder="To inst." inputMode="numeric" aria-label="Highest instance" style={{ ...input, flex: "1 1 70px", width: 80 }} />
                <button disabled={busy === "scan"} onClick={doScan} style={{ ...btn(true), flex: "1 1 90px" }}>{busy === "scan" ? "Scanning…" : "Scan"}</button>
              </div>
              {scanned && !devices.length && (
                <div style={{ ...small, marginTop: 8 }}>
                  Nothing answered. Check the laptop is on the controllers' subnet, then try scanning a controller's IP directly. A directed scan works where broadcasts don't make it back.
                </div>
              )}
              {devices.length > 0 && (
                <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6, maxHeight: 340, overflowY: "auto" }}>
                  {devices.map((d) => (
                    <button key={d.instance} onClick={() => openDevice(d)}
                      style={{
                        textAlign: "left", padding: "9px 11px", borderRadius: 4, cursor: "pointer",
                        border: `1px solid ${dev?.instance === d.instance ? C.bezel : C.chassisDark}`,
                        background: dev?.instance === d.instance ? C.bezel : C.paper,
                        color: dev?.instance === d.instance ? C.paper : C.ink,
                      }}>
                      <div style={{ fontFamily: FONT_D, fontSize: 17, fontWeight: 600 }}>{d.name || `Device ${d.instance}`}</div>
                      <div style={{ fontSize: 11.5, opacity: 0.8 }}>
                        {d.instance} · {d.ip}{d.network != null ? ` · net ${d.network} mac ${d.mac}` : ""}{d.model ? ` · ${d.model}` : d.vendor ? ` · ${d.vendor}` : ""}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* trend */}
          {dev && hist.length > 1 && (
            <div style={{ background: C.bezel, padding: "10px 10px 6px", borderRadius: 5, marginTop: 10 }}>
              <div style={{ background: C.paper, borderRadius: 3, overflow: "hidden" }}>
                <Chart hist={hist} sp={typeof spNow === "number" ? spNow : hist[hist.length - 1].sp} span={Math.max(60, span)} l={pseudo} />
              </div>
              <div style={{ display: "flex", gap: 13, padding: "8px 4px 2px", flexWrap: "wrap", fontSize: 11, color: C.chassisDark }}>
                {[["measured", C.ink], ["setpoint", C.chw], ...(map.out ? [["output", C.valve]] : [])].map(([t, c]) => (
                  <span key={t}><i style={{ display: "inline-block", width: 14, height: 2, background: c, verticalAlign: "middle", marginRight: 5 }} />{t}</span>
                ))}
                <span style={{ marginLeft: "auto" }}>
                  {[300, 600, 1800, 3600].map((s) => (
                    <button key={s} onClick={() => setSpan(s)} style={{ background: "none", border: "none", color: span === s ? C.paper : C.chassisDark, fontFamily: FONT_D, fontSize: 14, cursor: "pointer", padding: "0 5px" }}>
                      {s >= 3600 ? `${s / 3600}h` : `${s / 60}m`}
                    </button>
                  ))}
                </span>
              </div>
            </div>
          )}
          {dev && stale && <div style={{ ...small, color: C.fault, marginTop: 6 }}>Lost contact: {stale}</div>}
        </div>

        <div className="lab-col lab-col-right">
          {/* 3 — points */}
          {dev && (
            <div style={card}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={h2}>3 · Points</div>
                <div style={{ display: "flex", border: `1px solid ${C.bezelLight}`, borderRadius: 4, overflow: "hidden" }}>
                  {[["generic", "Generic"], ["siemens", "Siemens"]].map(([m, lab]) => (
                    <button key={m} onClick={() => { setFlavour(m); resetLive(); }}
                      style={{ padding: "5px 12px", border: "none", cursor: "pointer", fontFamily: FONT_D, fontSize: 14.5, fontWeight: 600, background: flavour === m ? C.bezel : "transparent", color: flavour === m ? C.paper : C.ink }}>
                      {lab}
                    </button>
                  ))}
                </div>
              </div>
              <div style={{ ...small, marginTop: 4 }}>
                {busy === "points" ? "Reading the controller's point list…" : points ? `${points.filter((p) => p.numeric !== false).length} analog and loop points to pick from (${total} objects in the controller).` : "No point list yet."}
                {" "}Tap a row to choose its point. Picking a BACnet Loop object fills in the rest.
              </div>

              {roles.map((r) => {
                const pt = map[r.id], v = vals[r.id], o = originals[r.id];
                return (
                  <div key={r.id} style={{ padding: "10px 0", borderTop: `1px solid ${C.chassisDark}`, marginTop: 6 }}>
                    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                      <button disabled={!points} onClick={() => setPicking(r.id)}
                        style={{ background: "none", border: "none", padding: 0, textAlign: "left", cursor: points ? "pointer" : "default", minWidth: 0, color: C.ink }}>
                        <div style={{ fontFamily: FONT_D, fontSize: 17, fontWeight: 600 }}>
                          {r.label}{r.hint && <span style={{ fontWeight: 500, fontSize: 13, color: C.label }}> · {r.hint}</span>}
                        </div>
                        <div style={{ fontSize: 11.5, color: pt ? C.label : C.chw, overflowWrap: "anywhere" }}>
                          {pt ? `${pt.name} · ${label(pt)}` : points ? "Choose a point…" : ""}
                        </div>
                      </button>
                      <div style={{ textAlign: "right", flexShrink: 0 }}>
                        <div style={{ fontFamily: FONT_D, fontSize: 23, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                          {pt ? (v?.error ? "err" : v ? fmtRole(r.id, v.value) : "—") : ""}
                          {pt && <span style={{ fontSize: 11, fontWeight: 500, color: C.label, marginLeft: 3 }}>{roleLook(r.id).unitsText}</span>}
                        </div>
                        {v?.error && <div style={{ fontSize: 11, color: C.fault, maxWidth: 140 }}>{v.error}</div>}
                        {o && written[r.id] && <div style={{ fontSize: 11, color: C.amber }}>was {fmtRole(r.id, o.value)}</div>}
                        {pt && (
                          <button onClick={() => setFacetRole(facetRole === r.id ? null : r.id)} aria-label={`Facets for ${r.label}`}
                            style={{ background: "none", border: "none", padding: 0, color: C.chw, fontSize: 11.5, cursor: "pointer" }}>
                            Facets
                          </button>
                        )}
                      </div>
                    </div>
                    {pt && facetRole === r.id && (
                      <FacetEditor ui={ui} facet={liveRecord?.facets?.[roleKey(r.id)]} reported={pt.units}
                        sample={typeof v?.value === "number" ? v.value : 12.3456}
                        onChange={(f) => updateRecord(liveId, (rec) => withFacet(rec, roleKey(r.id), f), liveDevice)}
                        onDone={() => setFacetRole(null)} />
                    )}
                    {r.write && pt && writes && (
                      <div style={{ display: "flex", gap: 6, marginTop: 7, alignItems: "center" }}>
                        <input value={drafts[r.id] ?? ""} onChange={(e) => setDrafts((d) => ({ ...d, [r.id]: e.target.value }))}
                          placeholder="New value" inputMode="decimal" aria-label={`New ${r.label}`} style={{ ...input, flex: 1, width: 90 }}
                          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.nextSibling?.click(); }} />
                        <button disabled={busy === "write" || !Number.isFinite(parseFloat(drafts[r.id]))}
                          onClick={() => setConfirm({ role: r.id, value: parseFloat(drafts[r.id]) })}
                          style={{ ...btn(true), padding: "8px 12px" }}>Write</button>
                        {written[r.id] && (
                          <button disabled={busy === "write"} onClick={() => setConfirm({ role: r.id, restore: true })} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Undo</button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* 4 — writes */}
          {dev && mapped.length > 0 && (
            <div style={card}>
              <div style={h2}>4 · Change the tuning</div>
              <label style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 8, fontSize: 13, lineHeight: 1.45, cursor: "pointer" }}>
                <input type="checkbox" checked={writes} onChange={(e) => setWrites(e.target.checked)} style={{ marginTop: 3 }} />
                <span>Allow writes to this controller. This is live equipment. Every write asks first and the original values are kept so you can put them back.</span>
              </label>
              {writes && (
                <div style={{ display: "flex", alignItems: "center", gap: 7, marginTop: 8, fontSize: 12, color: C.label, flexWrap: "wrap" }}>
                  <span>Priority for commandable points</span>
                  {[8, 16].map((p) => (
                    <button key={p} onClick={() => setPriority(p)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13.5, background: priority === p ? C.bezel : C.chassis, color: priority === p ? C.paper : C.ink }}>{p}</button>
                  ))}
                  <span>{priority === 8 ? "manual operator, like a Desigo command" : "lowest, a program can override it"}</span>
                </div>
              )}
              {Object.keys(written).length > 0 && (
                <button disabled={busy === "write"} onClick={() => setConfirm({ all: true })} style={{ ...btn(false), width: "100%", marginTop: 10, borderColor: C.amber }}>
                  Put back everything I changed ({Object.keys(written).length})
                </button>
              )}
              {notice && (
                <div style={{ marginTop: 10, padding: "8px 10px", borderRadius: 4, fontSize: 12.5, lineHeight: 1.45, background: notice.bad ? C.amber : C.ok, color: notice.bad ? "#241a05" : "#fff" }}>
                  {notice.text}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {dev && points && (
        <div style={card}>
          <div style={h2}>5 · Job record and EDE export</div>
          <div style={{ ...small, marginBottom: 8 }}>
            Saved in this browser as you type. Points you map above are ticked for you.
          </div>
          <JobRecord ui={ui} record={liveRecord} points={points} live author={author} setAuthor={setAuthor}
            update={(fn) => updateRecord(liveId, fn, liveDevice)} onCopy={copyRecord} exists={recordExists} />
        </div>
      )}

      {savedRecords()}

      <div style={{ textAlign: "center", fontSize: 11, color: C.label, padding: "14px 0 6px" }}>
        Loop Lab · live mode · v{version}
      </div>

      {viewing && records[viewing] && !records[viewing].deleted && (
        <Modal onClose={() => setViewing(null)} wide>
          <div style={{ background: C.bezel, color: C.paper, padding: "14px 16px" }}>
            <div style={{ fontFamily: FONT_D, fontSize: 12.5, letterSpacing: 1.4, opacity: 0.85, fontWeight: 600, color: C.gridBold }}>JOB RECORD</div>
            <div style={{ fontFamily: FONT_D, fontSize: 25, fontWeight: 700, lineHeight: 1.1 }}>{recordName(records[viewing])}</div>
          </div>
          <div style={{ padding: 14 }}>
            <JobRecord key={`${viewing}:${!!viewPoints}`} ui={ui} record={records[viewing]} points={viewPoints} live={false} author={author} setAuthor={setAuthor}
              update={(fn) => updateRecord(viewing, fn)} onCopy={copyRecord} exists={recordExists} />
            <button onClick={() => setViewing(null)} style={{ ...btn(false), width: "100%", marginTop: 10 }}>Close</button>
          </div>
        </Modal>
      )}

      {picking && (
        <Modal onClose={() => { setPicking(null); setFilter(""); }} wide>
          <div style={{ background: C.chw, color: "#fff", padding: "14px 16px" }}>
            <div style={{ fontFamily: FONT_D, fontSize: 12.5, letterSpacing: 1.4, opacity: 0.85, fontWeight: 600 }}>Choose a point</div>
            <div style={{ fontFamily: FONT_D, fontSize: 25, fontWeight: 700, lineHeight: 1.1 }}>{roles.find((r) => r.id === picking)?.label}</div>
          </div>
          <div style={{ padding: 12 }}>
            <input autoFocus value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by name or AV-12"
              style={{ ...input, width: "100%" }} />
            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
              {shown.slice(0, 300).map((p) => (
                <div key={`${p.type}:${p.instance}`} style={{ display: "flex", gap: 6 }}>
                  <button onClick={() => choose(picking, p)}
                    style={{ flex: 1, textAlign: "left", padding: "7px 9px", borderRadius: 4, border: `1px solid ${C.chassisDark}`, background: C.paper, cursor: "pointer", color: C.ink, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600, overflowWrap: "anywhere" }}>{p.name}</div>
                    <div style={{ fontSize: 11.5, color: C.label }}>{p.short}-{p.instance} · {(() => { const lk = applyFacets(liveRecord?.facets?.[facetKey(p.type, p.instance, listProp(p))], p.unitsText); return `${formatValue(p.value, lk.decimals)} ${lk.unitsText}`; })()}</div>
                  </button>
                  {p.type === 12 && (
                    <button onClick={() => fillFromLoop(p)} style={{ ...btn(true), padding: "6px 9px", fontSize: 13 }}>Use whole loop</button>
                  )}
                </div>
              ))}
              {shown.length > 300 && <div style={small}>{shown.length - 300} more. Narrow the filter.</div>}
              {!shown.length && <div style={small}>No points match.</div>}
            </div>
            {map[picking] && (
              <button onClick={() => { setMap((m) => { const n = { ...m }; delete n[picking]; return n; }); setPicking(null); resetLive(); }}
                style={{ ...btn(false), width: "100%", marginTop: 10 }}>Clear this point</button>
            )}
          </div>
        </Modal>
      )}

      {confirm && (
        <Modal onClose={() => setConfirm(null)}>
          <div style={{ background: C.amber, color: "#241a05", padding: "14px 16px" }}>
            <div style={{ fontFamily: FONT_D, fontSize: 12.5, letterSpacing: 1.4, opacity: 0.85, fontWeight: 600 }}>Write to live equipment</div>
            <div style={{ fontFamily: FONT_D, fontSize: 25, fontWeight: 700, lineHeight: 1.1 }}>
              {confirm.all ? "Put everything back?" : confirm.restore ? "Put this back?" : "Write this value?"}
            </div>
          </div>
          <div style={{ padding: 16, fontSize: 13.5, lineHeight: 1.55 }}>
            {confirm.all ? (
              <div>
                {Object.keys(written).map((role) => {
                  const r = roles.find((x) => x.id === role);
                  return <div key={role}>{r?.label}: {written[role].commandable ? `release priority ${written[role].priority}` : `write ${fmtRole(role, originals[role]?.value)}`}</div>;
                })}
              </div>
            ) : (() => {
              const r = roles.find((x) => x.id === confirm.role), pt = map[confirm.role], w = written[confirm.role];
              return (
                <>
                  <div><strong>{r.label}</strong> · {pt.name} ({label(pt)}) on device {dev.instance}</div>
                  <div style={{ fontFamily: FONT_D, fontSize: 24, fontWeight: 700, margin: "8px 0" }}>
                    {fmtRole(confirm.role, vals[confirm.role]?.value)} → {confirm.restore ? (w.commandable ? "released" : fmtRole(confirm.role, originals[confirm.role]?.value)) : confirm.value} {roleLook(confirm.role).unitsText}
                  </div>
                  <div style={{ color: C.label, fontSize: 12.5 }}>
                    {confirm.restore
                      ? w.commandable ? `Releases priority ${w.priority}, so the point goes back to whatever was driving it before.` : "Writes the value it had when you mapped it."
                      : commandable[confirm.role] ? `Commandable point, written at priority ${priority}. Undo releases it.` : "Plain point, written directly. Undo writes the old value back."}
                  </div>
                </>
              );
            })()}
            <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
              <button disabled={busy === "write"} onClick={() => (confirm.all ? restoreAll().then(() => setConfirm(null)) : doWrite(confirm))} style={{ ...btn(true), flex: 1 }}>
                {busy === "write" ? "Writing…" : "Write it"}
              </button>
              <button onClick={() => setConfirm(null)} style={btn(false)}>Cancel</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
