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
export const recordId = (dev) => `${dev.instance}:${dev.name || ""}`;

// The point's own BACnet description and your note, both kept.
const describe = (p) => [p.description, p.notes].map((s) => (s || "").trim()).filter(Boolean).join(" | ");

/**
 * @param {object} o
 * @param {string} o.project
 * @param {string} o.author
 * @param {Array<{device: object, notes?: string, points: object[]}>} o.devices
 * @returns {string} the file, CRLF line endings
 */
export function buildEde({ project, author, devices, date = new Date() }) {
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

  for (const { device: dev, notes, points } of devices) {
    const devName = cell(dev.name) || `Device ${dev.instance}`;
    const devDesc = [dev.description, dev.location && `Location: ${dev.location}`, dev.ip && `IP ${dev.ip}`, notes]
      .map((s) => cell(s)).filter(Boolean).join(" | ");
    lines.push([key(devName, dev, { type: 8, instance: dev.instance }), dev.instance, devName, 8, dev.instance,
      devDesc, "", "", "", "", "", "", "", "", "", ""].join(";"));
    const sorted = [...points].sort((a, b) => a.type - b.type || a.instance - b.instance);
    for (const p of sorted) {
      lines.push([
        key(p.name, dev, p), dev.instance, cell(p.name), p.type, p.instance,
        cell(describe(p)), "", "", "", p.settable ? "Y" : "N", "", "", "", "",
        p.units != null ? p.units : "", "",
      ].join(";"));
    }
  }
  return lines.join("\r\n") + "\r\n";
}

// A plain-text page of everything you wrote down, for the job folder.
export function buildNotes(records, date = new Date()) {
  const out = [];
  const projects = [...new Set(records.map((r) => r.project || "(no project)"))];
  for (const proj of projects) {
    out.push(`${proj}`, "=".repeat(Math.max(8, proj.length)), "");
    for (const r of records.filter((x) => (x.project || "(no project)") === proj)) {
      const d = r.device;
      out.push(`${d.name || "Device"} · device ${d.instance} · ${d.ip || ""}${d.network != null ? ` · net ${d.network} mac ${d.mac}` : ""}`);
      const meta = [d.vendor, d.model, d.location && `location ${d.location}`, d.firmware && `firmware ${d.firmware}`].filter(Boolean);
      if (meta.length) out.push(meta.join(" · "));
      if (r.notes) out.push("", ...r.notes.split(/\r?\n/).map((l) => `  ${l}`));
      const pts = Object.values(r.points || {}).filter((p) => p.checked || p.notes)
        .sort((a, b) => a.type - b.type || a.instance - b.instance);
      if (pts.length) out.push("", "  Points:");
      for (const p of pts) {
        out.push(`  ${p.checked ? "[x]" : "[ ]"} ${p.short || p.type}-${p.instance}  ${p.name}${p.unitsText ? ` (${p.unitsText})` : ""}`);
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
    if (!r || !r.device) continue;
    if (!out[id] || (r.updatedAt || 0) > (out[id].updatedAt || 0)) out[id] = r;
  }
  return out;
}
