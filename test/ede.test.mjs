/**
 * EDE export and job record helpers.
 *
 *   node test/ede.test.mjs
 */
import { buildEde, buildNotes, trimRecord, mergeRecords, safeName, recordId, formatValue, applyFacets, withFacet, mergePoints, recordName, buildEdeFiles, stateText, retarget, validInstance } from "../src/ede.js";

const out = [];
const check = (n, ok, extra) => out.push(`${ok ? "pass" : "FAIL"}  ${n}${extra ? `  (${extra})` : ""}`);

const dev = { instance: 2001, name: "PXC-AHU3", ip: "192.168.9.20", location: "Mech room 2", description: "AHU-3" };
const pts = [
  { type: 2, instance: 11, short: "AV", name: "AHU3.CLG.PID.Kp", description: "", units: 95, settable: true, notes: "was 4, now 6" },
  { type: 0, instance: 1, short: "AI", name: "AHU3.DA-T", description: "Discharge air; temp", units: 64, settable: false, notes: "" },
  { type: 3, instance: 1, short: "BI", name: "AHU3.DA-T", description: "", units: null, settable: false, notes: "line one\nline two" },
];
const text = buildEde({ project: "Salmon Creek; Phase 2", author: "David", devices: [{ device: dev, notes: "Retuned CHW valve", points: pts }], date: new Date(2026, 11, 18) });
const lines = text.split("\r\n").filter(Boolean);

check("header is EDE 2.3", lines[0] === "#Engineering-Data-Exchange - B.I.G.-EU" && lines[5] === "VERSION_OF_LAYOUT;2.3");
check("project, date and author", lines[1] === "PROJECT_NAME;Salmon Creek, Phase 2" && lines[3] === "TIMESTAMP_OF_LAST_CHANGE;2026-12-18" && lines[4] === "AUTHOR_OF_LAST_CHANGE;David");
check("column header present", lines[7].startsWith("# keyname;device obj.-instance;object-name"));
check("CRLF line endings", text.includes("\r\n") && !/[^\r]\n/.test(text));

const rows = lines.slice(8).map((l) => l.split(";"));
check("every row has 16 columns", rows.every((r) => r.length === 16), rows.map((r) => r.length).join(","));
check("device object first", rows[0][3] === "8" && rows[0][1] === "2001" && rows[0][2] === "PXC-AHU3" && /Retuned CHW valve/.test(rows[0][5]) && /Mech room 2/.test(rows[0][5]));
check("points sorted by type then instance", rows.slice(1).map((r) => r[3]).join(",") === "0,2,3");
const ai = rows[1], av = rows[2], bi = rows[3];
check("description keeps BACnet text and drops semicolons", ai[5] === "Discharge air, temp");
check("your note goes in the description", av[5] === "was 4, now 6");
check("multi-line notes flattened", bi[5] === "line one line two");
check("settable and units", av[9] === "Y" && ai[9] === "N" && ai[14] === "64" && bi[14] === "");
check("keynames unique when names repeat", new Set(rows.map((r) => r[0])).size === rows.length && bi[0] === "AHU3.DA-T_2001", rows.map((r) => r[0]).join(" | "));

const two = buildEde({ project: "P", author: "", devices: [
  { device: { instance: 1, name: "A" }, points: [{ type: 2, instance: 1, name: "SP", units: 64, settable: true }] },
  { device: { instance: 2, name: "B" }, points: [{ type: 2, instance: 1, name: "SP", units: 64, settable: true }] },
] }).split("\r\n").filter(Boolean).slice(8).map((l) => l.split(";"));
check("several devices in one file", two.length === 4 && two[2][3] === "8" && two[3][1] === "2" && new Set(two.map((r) => r[0])).size === 4);

const withF = buildEde({ project: "P", author: "", devices: [{ device: dev, points: [pts[1]], facets: { "0:1:85": { units: 62, decimals: 1 } } }] })
  .split("\r\n").filter(Boolean).slice(8).map((l) => l.split(";"));
check("a units facet changes the EDE unit code", withF[1][14] === "62");
check("formatValue honours decimals", formatValue(55.2849, 1) === "55.3" && formatValue(55.2849, 0) === "55" && formatValue(55.2849, null) === "55.28" && formatValue(7, null) === "7");
const look = applyFacets({ units: 58, decimals: 2 }, "Pa");
check("facets relabel units", look.unitsText === "inWC" && look.decimals === 2 && applyFacets(null, "°F").unitsText === "°F" && applyFacets({ text: "%open" }, "%").unitsText === "%open");
const wf = withFacet({ facets: { a: { units: 1 } } }, "a", { units: null, text: null, decimals: null });
check("an all-default facet is removed", !("a" in wf.facets));

const all = [
  { type: 0, instance: 1, short: "AI", name: "DA-T", units: 64 },
  { type: 2, instance: 11, short: "AV", name: "Kp", units: 95, settable: true },
  { type: 2, instance: 12, short: "AV", name: "Tn", units: 73, settable: true },
];
const merged2 = mergePoints(all, { points: { "2:11": { checked: true, notes: "raised" }, "5:9": { type: 5, instance: 9, name: "gone", checked: true } } });
check("merge lays ticks over the full list and keeps vanished points", merged2.length === 4 && merged2[1].checked && merged2[1].notes === "raised" && !merged2[0].checked && merged2[3].name === "gone");
const full = buildEde({ project: "P", author: "", markUsed: true, devices: [{ device: dev, points: merged2 }] })
  .split("\r\n").filter(Boolean).slice(9).map((l) => l.split(";"));
check("full export flags used points", full.length === 4 && full.filter((r) => r[5].startsWith("[USED]")).length === 2 && full.find((r) => r[2] === "Kp")[5] === "[USED] | raised" && full.find((r) => r[2] === "DA-T")[5] === "");
const usedOnly = buildEde({ project: "P", author: "", devices: [{ device: dev, points: merged2.filter((p) => p.checked) }] });
check("used-only export has no marker", !usedOnly.includes("[USED]"));

const named = buildEde({ project: "P", author: "", devices: [{ device: { instance: 104011, name: "AC Drive 104011" }, label: "ABB Drive", points: [] }] })
  .split("\r\n").filter(Boolean)[8].split(";");
check("a renamed controller keeps its BACnet object name", named[0] === "ABB Drive" && named[2] === "AC Drive 104011" && named[5].startsWith("ABB Drive"), named.join(";"));
check("record name prefers your label", recordName({ label: "ABB Drive", device: { name: "AC Drive", instance: 1 } }) === "ABB Drive" && recordName({ label: " ", device: { name: "AC Drive", instance: 1 } }) === "AC Drive");

const bin = buildEdeFiles({ project: "P", author: "", devices: [{ device: dev, points: [
  { type: 3, instance: 1, name: "SF-S", settable: false },
  { type: 4, instance: 1, name: "SF-C", settable: true },
  { type: 3, instance: 2, name: "EF-S", settable: false },
  { type: 0, instance: 1, name: "DA-T", units: 64 },
], facets: { "3:1:85": { states: ["Off", "Running"] }, "4:1:85": { states: ["Stop", "Start"] }, "3:2:85": { states: ["Off", "Running"] }, "0:1:85": { units: 62 } } }] });
const brow = bin.ede.split("\r\n").filter(Boolean).slice(9).map((l) => l.split(";"));
const byName = (n) => brow.find((r) => r[2] === n);
check("binary points point at shared state texts", byName("SF-S")[13] === "1" && byName("EF-S")[13] === "1" && byName("SF-C")[13] === "2" && byName("DA-T")[13] === "" && byName("SF-S")[14] === "");
const srows = bin.states.split("\r\n").filter((l) => l && !l.startsWith("#") && !l.startsWith("PROJECT"));
check("state text file lists each pair once", srows.length === 2 && srows[0] === "1;Off;Running" && srows[1] === "2;Stop;Start", srows.join(" | "));
check("no state texts, no state file", buildEdeFiles({ project: "P", author: "", devices: [{ device: dev, points: [pts[1]] }] }).states === null);
check("state text display", stateText(1, { states: ["Off", "Running"] }) === "Running" && stateText(0, { states: ["Off", "Running"] }) === "Off" && stateText(1, null) === null && stateText(55.2, { states: ["a", "b"] }) === null);
check("a cleared state text facet is removed", !("k" in withFacet({ facets: { k: { states: ["a", "b"] } } }, "k", { units: null, text: null, decimals: null, states: ["", ""] }).facets));

const moved = retarget({ project: "Kokusai", label: "ABB Drive", device: { instance: 104011, name: "AC Drive 104011", ip: "192.168.9.22", network: 5, mac: "0a", location: "MCC", model: "ACH580" } }, { instance: 43827, name: "" });
check("retarget swaps the instance and drops site details", moved.instance === 43827 && moved.name === "AC Drive 104011" && moved.ip === "" && moved.network === null && moved.location === "" && moved.model === "ACH580" && /ABB Drive 104011, Kokusai/.test(moved.basedOn));
const mrows = buildEde({ project: "New Job", author: "", devices: [{ device: moved, label: "ABB Drive", points: [{ type: 2, instance: 5, name: "Speed Ref", units: 98, settable: true }] }] })
  .split("\r\n").filter(Boolean).slice(8).map((l) => l.split(";"));
check("retargeted export uses the new instance everywhere", mrows.every((r) => r[1] === "43827") && mrows[0][4] === "43827" && mrows[1][4] === "5" && /Points from ABB Drive 104011/.test(mrows[0][5]) && !/192\.168/.test(mrows[0][5]));
check("device instance validation", validInstance("43827") && validInstance("0") && !validInstance("4194303") && !validInstance("12a") && !validInstance("-1") && !validInstance(""));

const rec = {
  id: recordId(dev), project: "Salmon Creek", notes: "Retuned", device: dev, updatedAt: 5,
  points: {
    "2:11": { ...pts[0], checked: true },
    "0:1": { ...pts[1], checked: false, notes: "" },
    "3:1": { ...pts[2], checked: false },
  },
};
const trimmed = trimRecord(rec);
check("records keep only ticked or noted points", Object.keys(trimmed.points).sort().join(",") === "2:11,3:1");

const notes = buildNotes([trimmed]);
check("notes text lists project, device and points", /Salmon Creek/.test(notes) && /\[x\] AV-11/.test(notes) && /\[ \] BI-1/.test(notes) && /line two/.test(notes));

const merged = mergeRecords({ a: { device: dev, updatedAt: 10, project: "new" } }, { a: { device: dev, updatedAt: 5, project: "old" }, b: { device: dev, updatedAt: 1 }, junk: { nope: 1 } });
check("restore keeps the newer copy and skips junk", merged.a.project === "new" && merged.b && !merged.junk);
check("safe file names", safeName("Salmon Creek / AHU-3: ph.2") === "Salmon_Creek_AHU-3_ph.2");

console.log(out.join("\n"));
const failed = out.filter((s) => s.startsWith("FAIL")).length;
console.log(`\n${out.length - failed}/${out.length} passed`);
process.exit(failed ? 1 : 0);
