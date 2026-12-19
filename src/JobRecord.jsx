import React, { useState } from "react";
import { buildEde, buildNotes, download, safeName, pointKey } from "./ede.js";

/* ============================================================
   JOB RECORD — project, notes and a ticked point list for one
   controller, with EDE export. Works live (full point list from the
   bridge) or offline (just the points saved in the record).
   ============================================================ */

const meta = (p) => ({
  type: p.type, instance: p.instance, short: p.short, name: p.name, description: p.description || "",
  units: p.units ?? null, unitsText: p.unitsText || "", settable: !!p.settable,
});
const show = (v) => (typeof v === "number" ? (Math.abs(v) >= 100 || Number.isInteger(v) ? String(Math.round(v * 10) / 10) : v.toFixed(2)) : v == null ? "" : String(v));
const PAGE = 150;

export default function JobRecord({ ui, record, update, livePoints, author, setAuthor }) {
  const { C, FONT_D, btn, btnSm } = ui;
  const [filter, setFilter] = useState("");
  const [onlyChecked, setOnlyChecked] = useState(!livePoints);
  const [limit, setLimit] = useState(PAGE);
  const input = { padding: "7px 9px", fontSize: 14, borderRadius: 4, border: `1px solid ${C.bezelLight}`, background: C.paper, color: C.ink, minWidth: 0, fontFamily: "inherit" };
  const small = { fontSize: 12, color: C.label, lineHeight: 1.45 };

  const saved = record.points || {};
  const rows = livePoints
    ? livePoints.map((p) => ({ ...p, checked: !!saved[pointKey(p)]?.checked, notes: saved[pointKey(p)]?.notes || "" }))
    : Object.values(saved).sort((a, b) => a.type - b.type || a.instance - b.instance);
  const checked = rows.filter((r) => r.checked);
  const f = filter.trim().toLowerCase();
  const shown = rows.filter((r) => (!onlyChecked || r.checked) &&
    (!f || `${r.name} ${r.short}-${r.instance} ${r.description || ""} ${r.notes || ""}`.toLowerCase().includes(f)));

  const setPoint = (p, patch) => update((r) => {
    const k = pointKey(p);
    const cur = r.points?.[k] || { checked: false, notes: "" };
    return { ...r, points: { ...r.points, [k]: { ...cur, ...meta(p), ...patch } } };
  });
  const setMany = (list, on) => update((r) => {
    const pts = { ...r.points };
    for (const p of list) { const k = pointKey(p); pts[k] = { ...(pts[k] || { notes: "" }), ...meta(p), checked: on }; }
    return { ...r, points: pts };
  });

  const exportEde = (points) => {
    const text = buildEde({ project: record.project, author, devices: [{ device: record.device, notes: record.notes, points }] });
    download(`${safeName(record.project)}_${safeName(record.device.name || `dev${record.device.instance}`)}_EDE.csv`, text);
  };

  const d = record.device;
  return (
    <div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
        <label style={small}>Project
          <input value={record.project || ""} onChange={(e) => update((r) => ({ ...r, project: e.target.value }))}
            placeholder="e.g. Legacy Salmon Creek AHU-3" style={{ ...input, width: "100%", display: "block", marginTop: 2 }} />
        </label>
        <label style={small}>Your name, for the export
          <input value={author} onChange={(e) => setAuthor(e.target.value)} style={{ ...input, width: "100%", display: "block", marginTop: 2 }} />
        </label>
      </div>
      <div style={{ ...small, marginTop: 8 }}>
        Device {d.instance} · {d.ip}{d.network != null ? ` · net ${d.network} mac ${d.mac}` : ""}
        {[d.vendor, d.model, d.location && `location ${d.location}`, d.firmware && `fw ${d.firmware}`].filter(Boolean).map((x) => ` · ${x}`).join("")}
      </div>
      <label style={{ ...small, display: "block", marginTop: 8 }}>Notes on this controller
        <textarea value={record.notes || ""} onChange={(e) => update((r) => ({ ...r, notes: e.target.value }))} rows={3}
          placeholder="What you changed, what you found, what to check next time"
          style={{ ...input, width: "100%", display: "block", marginTop: 2, resize: "vertical" }} />
      </label>

      <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap", alignItems: "center" }}>
        <input value={filter} onChange={(e) => { setFilter(e.target.value); setLimit(PAGE); }} placeholder="Filter points"
          aria-label="Filter points" style={{ ...input, flex: "1 1 160px" }} />
        <label style={{ ...small, display: "flex", gap: 5, alignItems: "center", cursor: "pointer" }}>
          <input type="checkbox" checked={onlyChecked} onChange={(e) => { setOnlyChecked(e.target.checked); setLimit(PAGE); }} />
          Ticked only
        </label>
        {livePoints && (
          <>
            <button onClick={() => setMany(shown, true)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Tick shown</button>
            <button onClick={() => setMany(shown, false)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Untick shown</button>
          </>
        )}
      </div>
      <div style={{ ...small, marginTop: 6 }}>
        {checked.length} ticked{livePoints ? ` of ${rows.length} points` : ""}. Tick the points you used; give any point a note.
      </div>

      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4, maxHeight: 520, overflowY: "auto" }}>
        {shown.slice(0, limit).map((p) => (
          <div key={pointKey(p)} style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "6px 8px", borderRadius: 4, background: p.checked ? C.paper : "transparent", border: `1px solid ${p.checked ? C.chassisDark : "transparent"}` }}>
            <input type="checkbox" checked={p.checked} onChange={() => setPoint(p, { checked: !p.checked })}
              aria-label={`Use ${p.name}`} style={{ marginTop: 4, flexShrink: 0, width: 17, height: 17 }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "baseline", justifyContent: "space-between" }}>
                <span style={{ fontSize: 13.5, fontWeight: 600, overflowWrap: "anywhere" }}>{p.name}</span>
                <span style={{ fontFamily: FONT_D, fontSize: 15, fontWeight: 600, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                  {show(p.value)}<span style={{ fontSize: 11, color: C.label, marginLeft: 2 }}>{p.unitsText}</span>
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: C.label }}>
                {p.short}-{p.instance}{p.description ? ` · ${p.description}` : ""}
              </div>
              {(p.checked || p.notes) && (
                <input value={p.notes || ""} onChange={(e) => setPoint(p, { notes: e.target.value })} placeholder="Note for this point"
                  aria-label={`Note for ${p.name}`} style={{ ...input, width: "100%", marginTop: 4, fontSize: 13, padding: "5px 8px" }} />
              )}
            </div>
          </div>
        ))}
        {shown.length > limit && (
          <button onClick={() => setLimit((l) => l + PAGE)} style={{ ...btn(false), marginTop: 4 }}>Show {Math.min(PAGE, shown.length - limit)} more of {shown.length - limit}</button>
        )}
        {!shown.length && <div style={small}>{onlyChecked ? "Nothing ticked yet." : "No points match."}</div>}
      </div>

      <div style={{ display: "flex", gap: 6, marginTop: 12, flexWrap: "wrap" }}>
        <button disabled={!checked.length} onClick={() => exportEde(checked)} style={{ ...btn(true), flex: "2 1 200px" }}>
          Export EDE · {checked.length} ticked point{checked.length === 1 ? "" : "s"}
        </button>
        {livePoints && (
          <button onClick={() => exportEde(rows)} style={{ ...btn(false), flex: "1 1 140px" }}>EDE · all {rows.length}</button>
        )}
        <button onClick={() => download(`${safeName(record.project)}_${safeName(d.name || `dev${d.instance}`)}_notes.txt`, buildNotes([record]), "text/plain")}
          style={{ ...btn(false), flex: "1 1 110px" }}>Notes .txt</button>
      </div>
    </div>
  );
}
