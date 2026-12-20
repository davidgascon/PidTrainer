import React, { useState } from "react";
import {
  buildEdeFiles, buildNotes, isBinary, stateText, STATE_PRESETS, download, safeName, pointKey,
  UNIT_OPTIONS, applyFacets, formatValue, withFacet, facetKey, listProp, mergePoints, retarget, validInstance, recordId,
} from "./ede.js";

/* Units and decimals for one value. Relabels only: picking °C for a point
   the controller reports in °F changes the label, not the number. */
export function FacetEditor({ ui, facet, reported, sample, onChange, onDone, binary }) {
  const { C, FONT_D, btn, btnSm } = ui;
  const f = facet || {};
  if (binary) return <StateEditor ui={ui} facet={facet} sample={sample} onChange={onChange} onDone={onDone} />;
  const custom = f.text != null;
  const sel = custom ? "custom" : f.units != null ? String(f.units) : "";
  const shown = applyFacets(facet, reported);
  const input = { padding: "6px 8px", fontSize: 13.5, borderRadius: 4, border: `1px solid ${C.bezelLight}`, background: C.paper, color: C.ink, minWidth: 0, fontFamily: "inherit" };
  const set = (patch) => onChange({ units: f.units ?? null, text: f.text ?? null, decimals: f.decimals ?? null, ...patch });
  return (
    <div style={{ padding: "8px 10px", background: C.chassis, border: `1px solid ${C.chassisDark}`, borderRadius: 4, marginTop: 6 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <span style={{ fontSize: 12, color: C.label, width: 56 }}>Units</span>
        <select value={sel} aria-label="Units" style={{ ...input, flex: "1 1 170px" }}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "") set({ units: null, text: null });
            else if (v === "custom") set({ units: null, text: f.text ?? shown.unitsText });
            else set({ units: Number(v), text: null });
          }}>
          <option value="">As the controller reports{reported ? ` (${reported})` : " (none)"}</option>
          {UNIT_OPTIONS.map(([group, list]) => (
            <optgroup key={group} label={group}>
              {list.map(([code, t]) => <option key={code} value={code}>{t}</option>)}
            </optgroup>
          ))}
          <option value="custom">Custom text…</option>
        </select>
        {custom && (
          <input value={f.text} onChange={(e) => set({ text: e.target.value })} aria-label="Custom units"
            placeholder="e.g. %open" style={{ ...input, flex: "1 1 90px", width: 90 }} />
        )}
      </div>
      <div style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center", marginTop: 7 }}>
        <span style={{ fontSize: 12, color: C.label, width: 56 }}>Decimals</span>
        {[null, 0, 1, 2, 3, 4].map((d) => (
          <button key={String(d)} onClick={() => set({ decimals: d })}
            style={{ ...btnSm, width: "auto", minWidth: 32, padding: "0 8px", fontSize: 13, background: (f.decimals ?? null) === d ? C.bezel : C.chassis, color: (f.decimals ?? null) === d ? C.paper : C.ink }}>
            {d == null ? "Auto" : d}
          </button>
        ))}
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 8 }}>
        <span style={{ fontSize: 12, color: C.label }}>
          Shows as <span style={{ fontFamily: FONT_D, fontSize: 16, fontWeight: 600, color: C.ink }}>{formatValue(sample, shown.decimals)} {shown.unitsText}</span>
          {f.units != null || custom ? <><br />Relabels only. The value isn't converted.</> : null}
        </span>
        <span style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          {facet && <button onClick={() => onChange(null)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Reset</button>}
          <button onClick={onDone} style={{ ...btn(true), padding: "6px 12px", fontSize: 14 }}>Done</button>
        </span>
      </div>
    </div>
  );
}

/* What a binary point's 0 and 1 are called. */
function StateEditor({ ui, facet, sample, onChange, onDone }) {
  const { C, FONT_D, btn, btnSm } = ui;
  const st = (facet && facet.states) || ["", ""];
  const input = { padding: "6px 8px", fontSize: 13.5, borderRadius: 4, border: `1px solid ${C.bezelLight}`, background: C.paper, color: C.ink, minWidth: 0, fontFamily: "inherit" };
  const set = (states) => onChange({ units: null, text: null, decimals: null, states });
  const preset = STATE_PRESETS.findIndex(([a, b]) => a === st[0] && b === st[1]);
  const now = typeof sample === "number" || typeof sample === "boolean" ? sample : 1;
  return (
    <div style={{ padding: "8px 10px", background: C.chassis, border: `1px solid ${C.chassisDark}`, borderRadius: 4, marginTop: 6 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <span style={{ fontSize: 12, color: C.label, width: 72 }}>State text</span>
        <select value={preset >= 0 ? String(preset) : st[0] || st[1] ? "custom" : ""} aria-label="State text preset" style={{ ...input, flex: "1 1 170px" }}
          onChange={(e) => { const v = e.target.value; if (v === "") onChange(null); else if (v !== "custom") set([...STATE_PRESETS[Number(v)]]); }}>
          <option value="">As the controller reports (0 / 1)</option>
          {STATE_PRESETS.map(([a, b], i) => <option key={a + b} value={i}>{a} / {b}</option>)}
          <option value="custom">Your own…</option>
        </select>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "auto 1fr auto 1fr", gap: 6, alignItems: "center", marginTop: 7 }}>
        <span style={{ fontSize: 12, color: C.label }}>0 =</span>
        <input value={st[0]} onChange={(e) => set([e.target.value, st[1]])} placeholder="e.g. Off" aria-label="Text for 0" style={input} />
        <span style={{ fontSize: 12, color: C.label }}>1 =</span>
        <input value={st[1]} onChange={(e) => set([st[0], e.target.value])} placeholder="e.g. Running" aria-label="Text for 1" style={input} />
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 8 }}>
        <span style={{ fontSize: 12, color: C.label }}>
          Now reads <span style={{ fontFamily: FONT_D, fontSize: 16, fontWeight: 600, color: C.ink }}>{stateText(now, facet) ?? String(Number(now))}</span>
        </span>
        <span style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          {facet && <button onClick={() => onChange(null)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Reset</button>}
          <button onClick={onDone} style={{ ...btn(true), padding: "6px 12px", fontSize: 14 }}>Done</button>
        </span>
      </div>
    </div>
  );
}

/* ============================================================
   JOB RECORD — project, notes and a ticked point list for one
   controller, with EDE export. Works live (full point list from the
   bridge) or offline (just the points saved in the record).
   ============================================================ */

const meta = (p) => ({
  type: p.type, instance: p.instance, short: p.short, name: p.name, description: p.description || "",
  units: p.units ?? null, unitsText: p.unitsText || "", settable: !!p.settable,
});
const PAGE = 150;

/**
 * points  the controller's whole point list: live from the bridge, or the
 *         snapshot saved with the record. null if neither is available, in
 *         which case only the ticked points can be shown and exported.
 * live    true when the values are current
 */
export default function JobRecord({ ui, record, update, points, live, author, setAuthor, onCopy, exists }) {
  const { C, FONT_D, btn, btnSm } = ui;
  const [filter, setFilter] = useState("");
  // A saved record opens on its ticked points, unless none are ticked yet:
  // then the whole list, ready to pick from.
  const [onlyChecked, setOnlyChecked] = useState(() => !live && Object.values(record.points || {}).some((p) => p.checked));
  const [limit, setLimit] = useState(PAGE);
  const [faceting, setFaceting] = useState(null);     // point key with the facet editor open
  // "Export for another job": same points, another device instance
  const [reuse, setReuse] = useState(false);
  const [rInst, setRInst] = useState("");
  const [rName, setRName] = useState("");
  const [rProject, setRProject] = useState("");
  const [rFull, setRFull] = useState(false);
  const [rSave, setRSave] = useState(true);
  const [rDone, setRDone] = useState(null);
  const input = { padding: "7px 9px", fontSize: 14, borderRadius: 4, border: `1px solid ${C.bezelLight}`, background: C.paper, color: C.ink, minWidth: 0, fontFamily: "inherit" };
  const small = { fontSize: 12, color: C.label, lineHeight: 1.45 };

  const saved = record.points || {};
  const rows = points
    ? mergePoints(points, record)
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

  const exportEde = (list, full) => {
    const { ede, states } = buildEdeFiles({ project: record.project, author, markUsed: full, devices: [{ device: record.device, label: record.label, notes: record.notes, points: list, facets: record.facets }] });
    const base = `${safeName(record.project)}_${safeName(record.label || record.device.name || `dev${record.device.instance}`)}_EDE_${full ? "full" : "used"}`;
    download(`${base}.csv`, ede);
    if (states) setTimeout(() => download(`${base}_StateTexts.csv`, states), 400);
  };

  const d = record.device;
  return (
    <div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
        <label style={small}>Project
          <input value={record.project || ""} onChange={(e) => update((r) => ({ ...r, project: e.target.value }))}
            placeholder="e.g. Legacy Salmon Creek AHU-3" style={{ ...input, width: "100%", display: "block", marginTop: 2 }} />
        </label>
        <label style={small}>Name for this controller
          <input value={record.label || ""} onChange={(e) => update((r) => ({ ...r, label: e.target.value }))}
            placeholder={record.device.name || `Device ${record.device.instance}`} aria-label="Name for this controller"
            style={{ ...input, width: "100%", display: "block", marginTop: 2 }} />
        </label>
        <label style={small}>Your name, for the export
          <input value={author} onChange={(e) => setAuthor(e.target.value)} style={{ ...input, width: "100%", display: "block", marginTop: 2 }} />
        </label>
      </div>
      <div style={{ ...small, marginTop: 8 }}>
        {record.label && d.name ? `BACnet name ${d.name} · ` : ""}Device {d.instance} · {d.ip}{d.network != null ? ` · net ${d.network} mac ${d.mac}` : ""}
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
        {points && (
          <>
            <button onClick={() => setMany(shown, true)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Tick shown</button>
            <button onClick={() => setMany(shown, false)} style={{ ...btnSm, width: "auto", padding: "0 9px", fontSize: 13 }}>Untick shown</button>
          </>
        )}
      </div>
      <div style={{ ...small, marginTop: 6 }}>
        {checked.length} ticked{points ? ` of ${rows.length} points` : ""}. Tick the points you used; give any point a note.
        {points && !live ? " Values are from when the list was last read." : ""}
        {!points ? " The full point list isn't saved in this browser, so only ticked points are shown. Open the controller live to save it." : ""}
      </div>

      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4, maxHeight: 520, overflowY: "auto" }}>
        {shown.slice(0, limit).map((p) => {
          const fk = facetKey(p.type, p.instance, listProp(p));
          const facet = record.facets?.[fk];
          const look = applyFacets(facet, p.unitsText);
          return (
          <div key={pointKey(p)} style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "6px 8px", borderRadius: 4, background: p.checked ? C.paper : "transparent", border: `1px solid ${p.checked ? C.chassisDark : "transparent"}` }}>
            <input type="checkbox" checked={p.checked} onChange={() => setPoint(p, { checked: !p.checked })}
              aria-label={`Use ${p.name}`} style={{ marginTop: 4, flexShrink: 0, width: 17, height: 17 }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "baseline", justifyContent: "space-between" }}>
                <span style={{ fontSize: 13.5, fontWeight: 600, overflowWrap: "anywhere" }}>{p.name}</span>
                <span style={{ fontFamily: FONT_D, fontSize: 15, fontWeight: 600, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                  {p.value === undefined ? "" : stateText(p.value, facet) ?? formatValue(p.value, look.decimals)}<span style={{ fontSize: 11, color: C.label, marginLeft: 2 }}>{look.unitsText}</span>
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: C.label, display: "flex", gap: 8, justifyContent: "space-between" }}>
                <span>{p.short}-{p.instance}{p.description ? ` · ${p.description}` : ""}</span>
                <button onClick={() => setFaceting(faceting === fk ? null : fk)} aria-label={`Facets for ${p.name}`}
                  style={{ background: "none", border: "none", padding: 0, color: facet ? C.ink : C.chw, fontSize: 11.5, cursor: "pointer", whiteSpace: "nowrap", fontWeight: facet ? 600 : 400 }}>
                  {!facet ? (isBinary(p) ? "State text" : "Facets")
                    : facet.states ? `${facet.states[0] || "0"} / ${facet.states[1] || "1"}`
                    : `${look.unitsText || "no units"} · ${look.decimals ?? "auto"} dp`}
                </button>
              </div>
              {faceting === fk && (
                <FacetEditor ui={ui} facet={facet} reported={p.unitsText} binary={isBinary(p)} sample={typeof p.value === "number" ? p.value : 12.3456}
                  onChange={(f) => update((r) => withFacet(r, fk, f))} onDone={() => setFaceting(null)} />
              )}
              {(p.checked || p.notes) && (
                <input value={p.notes || ""} onChange={(e) => setPoint(p, { notes: e.target.value })} placeholder="Note for this point"
                  aria-label={`Note for ${p.name}`} style={{ ...input, width: "100%", marginTop: 4, fontSize: 13, padding: "5px 8px" }} />
              )}
            </div>
          </div>
          );
        })}
        {shown.length > limit && (
          <button onClick={() => setLimit((l) => l + PAGE)} style={{ ...btn(false), marginTop: 4 }}>Show {Math.min(PAGE, shown.length - limit)} more of {shown.length - limit}</button>
        )}
        {!shown.length && <div style={small}>{onlyChecked ? "Nothing ticked yet." : "No points match."}</div>}
      </div>

      <div style={{ display: "flex", gap: 6, marginTop: 12, flexWrap: "wrap" }}>
        <button disabled={!checked.length} onClick={() => exportEde(checked, false)} style={{ ...btn(true), flex: "2 1 200px" }}>
          EDE · {checked.length} used point{checked.length === 1 ? "" : "s"}
        </button>
        {points && (
          <button onClick={() => exportEde(rows, true)} style={{ ...btn(false), flex: "2 1 200px" }}>
            Full EDE · all {rows.length}, used marked
          </button>
        )}
        <button onClick={() => download(`${safeName(record.project)}_${safeName(record.label || d.name || `dev${d.instance}`)}_notes.txt`, buildNotes([record]), "text/plain")}
          style={{ ...btn(false), flex: "1 1 110px" }}>Notes .txt</button>
      </div>

      <button onClick={() => { setReuse((v) => !v); setRDone(null); if (!rProject) setRProject(""); }}
        style={{ ...btn(false), width: "100%", marginTop: 8, borderStyle: "dashed" }}>
        {reuse ? "Hide" : "Export for another job…"}
      </button>
      {reuse && (() => {
        const ok = validInstance(rInst) && (checked.length > 0 || rFull);
        const newDev = ok ? retarget(record, { instance: Number(rInst), name: rName }) : null;
        const newId = newDev ? recordId(newDev) : null;
        const clash = newId && newId === record.id;
        const already = newId && exists && exists(newId);
        const go = () => {
          const list = rFull ? rows : checked;
          const proj = rProject.trim() || record.project;
          const { ede, states } = buildEdeFiles({ project: proj, author, markUsed: rFull,
            devices: [{ device: newDev, label: record.label, notes: "", points: list, facets: record.facets }] });
          const base = `${safeName(proj)}_${safeName(record.label || newDev.name || "device")}_${newDev.instance}_EDE_${rFull ? "full" : "used"}`;
          download(`${base}.csv`, ede);
          if (states) setTimeout(() => download(`${base}_StateTexts.csv`, states), 400);
          let saved = false;
          if (rSave && onCopy && !already) {
            onCopy({
              id: newId, project: proj, label: record.label || "", device: newDev, facets: record.facets || {},
              notes: `Set up from ${newDev.basedOn.replace(/^Points from /, "")}.`,
              points: Object.fromEntries(Object.entries(record.points || {}).map(([k, p]) => [k, { ...p }])),
              copiedFrom: record.id, createdAt: Date.now(),
            }, rows);
            saved = true;
          }
          setRDone(`Exported for device ${newDev.instance}${saved ? `, and saved as a record in ${proj || "no project"}` : ""}.`);
        };
        return (
          <div style={{ marginTop: 8, padding: "10px 12px", background: C.paper, border: `1px solid ${C.chassisDark}`, borderRadius: 4 }}>
            <div style={{ ...small, marginBottom: 8 }}>
              Same controller type on a new job? Export these points with the new device instance, ready to import before you're on site.
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
              <label style={small}>New device instance
                <input value={rInst} onChange={(e) => { setRInst(e.target.value); setRDone(null); }} inputMode="numeric" placeholder="e.g. 43827"
                  aria-label="New device instance" style={{ ...input, width: "100%", display: "block", marginTop: 2, borderColor: rInst && !validInstance(rInst) ? C.fault : C.bezelLight }} />
              </label>
              <label style={small}>Device name there
                <input value={rName} onChange={(e) => setRName(e.target.value)} placeholder={d.name || ""}
                  aria-label="Device name on the new job" style={{ ...input, width: "100%", display: "block", marginTop: 2 }} />
              </label>
              <label style={small}>New project
                <input value={rProject} onChange={(e) => setRProject(e.target.value)} placeholder={record.project || "Project"}
                  aria-label="New project" style={{ ...input, width: "100%", display: "block", marginTop: 2 }} />
              </label>
            </div>
            <div style={{ display: "flex", gap: 14, marginTop: 8, flexWrap: "wrap", fontSize: 13 }}>
              <label style={{ display: "flex", gap: 5, alignItems: "center", cursor: "pointer" }}>
                <input type="radio" checked={!rFull} onChange={() => setRFull(false)} /> {checked.length} used point{checked.length === 1 ? "" : "s"}
              </label>
              {points && (
                <label style={{ display: "flex", gap: 5, alignItems: "center", cursor: "pointer" }}>
                  <input type="radio" checked={rFull} onChange={() => setRFull(true)} /> All {rows.length}, used marked
                </label>
              )}
              {onCopy && (
                <label style={{ display: "flex", gap: 5, alignItems: "center", cursor: "pointer" }}>
                  <input type="checkbox" checked={rSave} onChange={(e) => setRSave(e.target.checked)} /> Also save it as a record for that job
                </label>
              )}
            </div>
            {rInst && !validInstance(rInst) && <div style={{ fontSize: 12, color: C.fault, marginTop: 6 }}>A device instance is a whole number from 0 to 4194302.</div>}
            {clash && <div style={{ fontSize: 12, color: C.fault, marginTop: 6 }}>That's this controller's own instance and name.</div>}
            {already && rSave && !clash && <div style={{ fontSize: 12, color: C.amber, marginTop: 6 }}>A record for device {rInst} with that name already exists. It won't be overwritten, but the export still works.</div>}
            <button disabled={!ok || clash} onClick={go} style={{ ...btn(true), width: "100%", marginTop: 10 }}>
              Export EDE for device {validInstance(rInst) ? rInst : "…"}
            </button>
            {rDone && <div style={{ fontSize: 12.5, color: C.ok, marginTop: 6 }}>{rDone}</div>}
          </div>
        );
      })()}
    </div>
  );
}
