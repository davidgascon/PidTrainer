/* ============================================================
   EDE export and job records

   EDE (Engineering Data Exchange, BIG-EU) is the semicolon-separated point
   list most BACnet front ends import: Desigo, Niagara, YABE and the rest.
   Layout 2.3, one row per object, the device object first.

   A job record is what the Live tab remembers about a controller you've
   been on: project, notes, and the points you ticked, each with its own
   note. Records live in this browser's storage and can be backed up to a
   JSON file. Only ticked or annotated points are kept, so a 2,000-point
   PXC doesn't fill the browser's storage.
   ============================================================ */

const pad = (n) => String(n).padStart(2, "0");
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Semicolons split columns and line breaks split rows, so neither may
// appear inside a field.
const cell = (v) => (v == null ? "" : String(v).replace(/\s*[\r\n]+\s*/g, " ").replace(/;/g, ",").trim());

export const pointKey = (p) => `${p.type}:${p.instance}`;

/* ---------- facets ----------
   Display settings per value, like Niagara facets: which units to show and
   how many decimals. Keyed by object and property, because one BACnet Loop
   object holds a setpoint, a measurement and the constants, and each wants
   its own. Facets relabel; they never convert. Showing a °C point as °F
   changes the label, not the number. */

// Property whose value a point-list row shows: a loop's measurement,
// everything else its present value.
export const listProp = (p) => (p.type === 12 ? 21 : 85);
export const facetKey = (type, instance, property) => `${type}:${instance}:${property ?? 85}`;

// Common HVAC engineering units with their BACnet codes.
export const UNIT_OPTIONS = [
  ["Temperature", [[64, "°F"], [62, "°C"], [63, "K"], [120, "Δ°F"], [122, "ΔK"]]],
  ["Humidity and air quality", [[29, "%RH"], [96, "ppm"]]],
  ["Pressure", [[58, "inWC"], [53, "Pa"], [54, "kPa"], [56, "psi"], [55, "bar"]]],
  ["Flow and velocity", [[84, "cfm"], [87, "L/s"], [135, "m³/h"], [85, "m³/s"], [89, "gpm"], [88, "L/min"], [77, "fpm"], [74, "m/s"]]],
  ["Percent and ratio", [[98, "%"], [95, "no units"]]],
  ["Time and rate", [[73, "s"], [72, "min"], [71, "h"], [100, "/min"], [101, "/s"]]],
  ["Electrical and power", [[47, "W"], [48, "kW"], [19, "kWh"], [5, "V"], [3, "A"], [2, "mA"], [27, "Hz"], [104, "rpm"], [50, "Btu/h"], [52, "tons"]]],
];
export const UNIT_TEXT = Object.fromEntries(UNIT_OPTIONS.flatMap(([, list]) => list).map(([c, t]) => [c, c === 95 ? "" : t]));

// The units text and decimals to show for a value, facets first.
export function applyFacets(f, unitsText) {
  const text = f && f.text != null ? f.text : f && f.units != null ? (UNIT_TEXT[f.units] ?? unitsText) : unitsText;
  return { unitsText: text || "", decimals: f && Number.isInteger(f.decimals) ? f.decimals : null };
}

// Set or clear one facet on a record. An all-default facet is removed.
export function withFacet(r, key, f) {
  const facets = { ...(r.facets || {}) };
  if (!f || (f.units == null && f.text == null && f.decimals == null && !hasStates(f))) delete facets[key];
  else facets[key] = f;
  return { ...r, facets };
}

/* Binary points: what to call 0 and 1. A state-text facet, saved like units
   and decimals, and exported as an EDE state-text file. */
export const BINARY_TYPES = new Set([3, 4, 5]);
export const isBinary = (p) => BINARY_TYPES.has(p.type);
export const STATE_PRESETS = [
  ["Off", "On"], ["False", "True"], ["Stopped", "Running"], ["Closed", "Open"],
  ["Normal", "Alarm"], ["Inactive", "Active"], ["Unoccupied", "Occupied"], ["Disabled", "Enabled"],
  ["No", "Yes"], ["Auto", "Hand"],
];
const hasStates = (f) => !!(f && Array.isArray(f.states) && (f.states[0] || f.states[1]));
// A binary value as its state text, or null if there's no state text.
export function stateText(v, f) {
  if (!hasStates(f)) return null;
  const on = v === true || v === 1 || v === "1";
  const off = v === false || v === 0 || v === "0";
  if (!on && !off) return null;
  return (on ? f.states[1] : f.states[0]) || String(on ? 1 : 0);
}

export function formatValue(v, decimals) {
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v !== "number" || !Number.isFinite(v)) return v == null ? "—" : String(v);
  if (decimals != null) return v.toFixed(decimals);
  if (Number.isInteger(v)) return String(v);
  return Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(2);
}
export const recordId = (dev) => `${dev.instance}:${dev.name || ""}`;
/**
 * The same controller type on another job: same points, new device
 * instance (and name, if it differs there). Site details that won't carry
 * over (IP, MS/TP address, location) are dropped, and where it came from
 * is noted so the export says what it's based on.
 */
export function retarget(record, { instance, name }) {
  const d = record.device || {};
  const from = `${(record.label && record.label.trim()) || d.name || "device"} ${d.instance}${record.project ? `, ${record.project}` : ""}`;
  return {
    ...d, instance, name: (name && name.trim()) || d.name,
    ip: "", port: null, network: null, mac: null, location: "",
    basedOn: `Points from ${from}`,
  };
}
export const validInstance = (v) => /^\d+$/.test(String(v).trim()) && Number(v) >= 0 && Number(v) <= 4194302;

// What to call a saved controller: your name for it, else its own.
export const recordName = (r) => (r.label && r.label.trim()) || r.device?.name || `Device ${r.device?.instance}`;

// The point's own BACnet description and your note, both kept. In a full
// export the points you used are flagged at the front, where they're easy
// to spot and to filter on in Excel or the importing tool.
export const USED_MARK = "[USED]";
const describe = (p, mark) => [mark && p.checked ? USED_MARK : "", p.description, p.notes]
  .map((s) => (s || "").trim()).filter(Boolean).join(" | ");

// The whole point list with your ticks and notes laid over it. Points you
// ticked that have since gone from the controller are kept, not dropped.
export function mergePoints(all, record) {
  const saved = (record && record.points) || {};
  const seen = new Set();
  const out = (all || []).map((p) => {
    const k = pointKey(p); seen.add(k);
    return { ...p, checked: !!saved[k]?.checked, notes: saved[k]?.notes || "" };
  });
  for (const [k, p] of Object.entries(saved)) if (!seen.has(k)) out.push({ ...p, checked: !!p.checked, notes: p.notes || "" });
  return out;
}

/**
 * @param {object} o
 * @param {string} o.project
 * @param {string} o.author
 * @param {Array<{device: object, notes?: string, points: object[]}>} o.devices
 * @returns {string} the file, CRLF line endings
 */
export function buildEde(o) { return buildEdeFiles(o).ede; }

/**
 * The EDE point list plus, if any binary point has state text, the
 * companion state-text file it refers to by number.
 * @returns {{ ede: string, states: string | null }}
 */
export function buildEdeFiles({ project, author, devices, date = new Date(), markUsed = false }) {
  const stateRefs = new Map();      // "off\u0000on" -> reference number
  const stateRef = (f) => {
    if (!hasStates(f)) return "";
    const k = `${cell(f.states[0])}\u0000${cell(f.states[1])}`;
    if (!stateRefs.has(k)) stateRefs.set(k, stateRefs.size + 1);
    return stateRefs.get(k);
  };
  const lines = [
    "#Engineering-Data-Exchange - B.I.G.-EU",
    `PROJECT_NAME;${cell(project) || "Loop Lab export"}`,
    "VERSION_OF_REFERENCEFILE;1",
    `TIMESTAMP_OF_LAST_CHANGE;${day(date)}`,
    `AUTHOR_OF_LAST_CHANGE;${cell(author)}`,
    "VERSION_OF_LAYOUT;2.3",
    "#mandatory;mandatory;mandatory;mandatory;mandatory;optional;optional;optional;optional;optional;optional;optional;optional;optional;optional;optional",
    "# keyname;device obj.-instance;object-name;object-type;object-instance;description;present-value-default;min-present-value;max-present-value;settable;supports COV;hi-limit;low-limit;state-text-reference;unit-code;vendor-specific-addres",
  ];

  // Keynames must be unique across the whole file. Use the object name, and
  // only qualify it when two objects share one.
  const used = new Set();
  const key = (name, dev, p) => {
    let k = cell(name) || `${p.short || p.type}-${p.instance}`;
    if (used.has(k)) k = `${k}_${dev.instance}`;
    if (used.has(k)) k = `${k}_${p.type}_${p.instance}`;
    used.add(k);
    return k;
  };

  for (const { device: dev, label, notes, points, facets = {} } of devices) {
    // The object name has to stay what the controller calls itself, or an
    // import won't match it. Your name for it goes in the keyname and the
    // description instead.
    const devName = cell(dev.name) || `Device ${dev.instance}`;
    const nick = cell(label);
    const devDesc = [nick && nick !== devName ? nick : "", dev.basedOn, dev.description, dev.location && `Location: ${dev.location}`, dev.ip && `IP ${dev.ip}`, notes]
      .map((s) => cell(s)).filter(Boolean).join(" | ");
    lines.push([key(nick || devName, dev, { type: 8, instance: dev.instance }), dev.instance, devName, 8, dev.instance,
      devDesc, "", "", "", "", "", "", "", "", "", ""].join(";"));
    const sorted = [...points].sort((a, b) => a.type - b.type || a.instance - b.instance);
    for (const p of sorted) {
      const f = facets[facetKey(p.type, p.instance, listProp(p))];
      lines.push([
        key(p.name, dev, p), dev.instance, cell(p.name), p.type, p.instance,
        cell(describe(p, markUsed)), "", "", "", p.settable ? "Y" : "N", "", "", "",
        isBinary(p) ? stateRef(f) : "",
        isBinary(p) ? "" : f?.units ?? (p.units != null ? p.units : ""), "",
      ].join(";"));
    }
  }
  const ede = lines.join("\r\n") + "\r\n";
  if (!stateRefs.size) return { ede, states: null };
  // Binary objects: text 1 is the inactive (0) state, text 2 the active (1).
  const st = [
    "#State Text Reference - B.I.G.-EU",
    `PROJECT_NAME;${cell(project) || "Loop Lab export"}`,
    "#Reference Number;Text 1;Text 2",
    ...[...stateRefs.entries()].map(([k, n]) => [n, ...k.split("\u0000")].join(";")),
  ];
  return { ede, states: st.join("\r\n") + "\r\n" };
}

// A plain-text page of everything you wrote down, for the job folder.
export function buildNotes(records, date = new Date()) {
  const unitsOf = (r, p) => applyFacets((r.facets || {})[facetKey(p.type, p.instance, listProp(p))], p.unitsText).unitsText;
  const out = [];
  const projects = [...new Set(records.map((r) => r.project || "(no project)"))];
  for (const proj of projects) {
    out.push(`${proj}`, "=".repeat(Math.max(8, proj.length)), "");
    for (const r of records.filter((x) => (x.project || "(no project)") === proj)) {
      const d = r.device;
      out.push(`${r.label ? `${r.label} (${d.name || "device"})` : d.name || "Device"} · device ${d.instance} · ${d.ip || ""}${d.network != null ? ` · net ${d.network} mac ${d.mac}` : ""}`);
      const meta = [d.vendor, d.model, d.location && `location ${d.location}`, d.firmware && `firmware ${d.firmware}`].filter(Boolean);
      if (meta.length) out.push(meta.join(" · "));
      if (r.notes) out.push("", ...r.notes.split(/\r?\n/).map((l) => `  ${l}`));
      const pts = Object.values(r.points || {}).filter((p) => p.checked || p.notes)
        .sort((a, b) => a.type - b.type || a.instance - b.instance);
      if (pts.length) out.push("", "  Points:");
      for (const p of pts) {
        out.push(`  ${p.checked ? "[x]" : "[ ]"} ${p.short || p.type}-${p.instance}  ${p.name}${unitsOf(r, p) ? ` (${unitsOf(r, p)})` : ""}`);
        if (p.notes) out.push(...p.notes.split(/\r?\n/).map((l) => `        ${l}`));
      }
      out.push("", `  Last updated ${r.updatedAt ? new Date(r.updatedAt).toLocaleString() : "—"}`, "", "");
    }
  }
  out.push(`Exported from Loop Lab ${day(date)}`);
  return out.join("\r\n") + "\r\n";
}

export const safeName = (s) => String(s || "export").replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "export";

export function download(name, text, type = "text/csv") {
  const blob = new Blob([text], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- storage ---------- */

const KEY = "looplab.records";

export function loadRecords() {
  try { return JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { return {}; }
}

// Keep only what's worth keeping: ticked points and points with notes.
export function trimRecord(r) {
  const points = {};
  for (const [k, p] of Object.entries(r.points || {})) if (p.checked || (p.notes && p.notes.trim())) points[k] = p;
  return { ...r, points };
}

export function saveRecords(all) {
  try { localStorage.setItem(KEY, JSON.stringify(all)); return true; } catch { return false; }
}

// Restore from a backup file. Newer copy of a record wins.
export function mergeRecords(current, incoming) {
  const out = { ...current };
  for (const [id, r] of Object.entries(incoming || {})) {
    if (!r || (!r.device && !r.deleted)) continue;
    if (!out[id] || (r.updatedAt || 0) > (out[id].updatedAt || 0)) out[id] = r;
  }
  return out;
}

/* ---------- point list snapshots ----------
   The full point list of each controller you keep a record for, so the
   full EDE and re-ticking work later with no bridge and no controller.
   A big PXC lists thousands of objects, more than browser localStorage
   comfortably holds, so these go in IndexedDB. Without IndexedDB (old
   browser, private window), everything still works except offline full
   exports. */

const DB_NAME = "looplab", STORE = "snapshots";
let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) { reject(new Error("no IndexedDB")); return; }
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    dbp.catch(() => { dbp = null; });
  }
  return dbp;
}
async function run(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
  });
}

// Only what an EDE row and the point list need, plus the last value read.
const slim = (p) => ({
  type: p.type, instance: p.instance, short: p.short, name: p.name, description: p.description || "",
  units: p.units ?? null, unitsText: p.unitsText || "", settable: !!p.settable, numeric: p.numeric !== false,
  value: typeof p.value === "number" || typeof p.value === "boolean" ? p.value : null,
});

// When each saved list was taken, kept beside the records so sync can tell
// what needs sending without opening every list.
const TIMES = "looplab.snapAt";
export const snapshotTimes = () => { try { return JSON.parse(localStorage.getItem(TIMES) || "{}") || {}; } catch { return {}; } };
const setTime = (id, at) => {
  const t = snapshotTimes();
  if (at == null) delete t[id]; else t[id] = at;
  try { localStorage.setItem(TIMES, JSON.stringify(t)); } catch { /* fine */ }
};

export const getSnapshot = (id) => run("readonly", (s) => s.get(id)).catch(() => null);
export const storeSnapshot = async (snap) => {
  try { await run("readwrite", (s) => s.put(snap, snap.id)); setTime(snap.id, snap.at); return true; } catch { return false; }
};
export const putSnapshot = (id, points) => storeSnapshot({ id, at: Date.now(), points: points.map(slim) });
export const deleteSnapshot = async (id) => { await run("readwrite", (s) => s.delete(id)).catch(() => {}); setTime(id, null); };
export const allSnapshots = () => run("readonly", (s) => s.getAll()).catch(() => []);
export const restoreSnapshots = async (list) => {
  for (const snap of list || []) {
    if (!snap || !snap.id || !Array.isArray(snap.points)) continue;
    const cur = await getSnapshot(snap.id);
    if (!cur || (snap.at || 0) > (cur.at || 0)) await storeSnapshot(snap);
  }
};
