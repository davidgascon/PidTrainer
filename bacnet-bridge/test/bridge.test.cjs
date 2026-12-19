/**
 * Bridge test: real UDP between the bridge and two fake controllers on
 * loopback addresses, driven through the bridge's HTTP API the same way the
 * Live tab drives it.
 *
 *   node bacnet-bridge/test/bridge.test.cjs
 *
 * One fake controller segments its big replies; the other can't, so the
 * bridge has to fall back to reading the object list a slot at a time.
 */
"use strict";

const http = require("node:http");
const B = require("../bridge.cjs");
const { serve } = require("./fake-device.cjs");

const out = [];
const check = (name, ok, extra) => out.push(`${ok ? "pass" : "FAIL"}  ${name}${extra ? `  (${extra})` : ""}`);

function call(port, method, path, body, { origin = "http://localhost:5173", host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: "127.0.0.1", port, method, path,
      headers: {
        ...(origin ? { Origin: origin } : {}),
        ...(host ? { Host: host } : {}),
        ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const txt = Buffer.concat(chunks).toString("utf8");
        let json = null; try { json = JSON.parse(txt); } catch {}
        resolve({ status: res.statusCode, json, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const BACNET_PORT = 47808 + Math.floor(Math.random() * 500) + 100;
  const segDev = await serve({ ip: "127.0.0.2", port: BACNET_PORT, instance: 2001, segmentation: true, maxApdu: 480 });
  const smallDev = await serve({ ip: "127.0.0.3", port: BACNET_PORT, instance: 2002, segmentation: false, maxApdu: 206, fillers: 60 });

  const client = new B.BacnetClient(() => {});
  client.timeout = 800;
  const server = B.createServer({ client, log: () => {}, config: {}, persist: false });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const api = (m, p, b, o) => call(port, m, p, b, o);

  try {
    let r = await api("GET", "/status");
    check("status answers an allowed origin", r.status === 200 && r.json.version === B.VERSION && r.headers["access-control-allow-origin"] === "http://localhost:5173");

    r = await api("GET", "/status", null, { origin: "https://evil.example" });
    check("other websites are refused", r.status === 403);

    r = await api("GET", "/status", null, { host: "attacker.example:47900" });
    check("a foreign Host header is refused", r.status === 403);

    r = await call(port, "OPTIONS", "/scan", null);
    check("preflight answered", r.status === 204);

    r = await api("POST", "/scan", { seconds: 1 });
    check("scan before binding explains itself", r.status >= 400 && /isn't bound/.test(r.json.error));

    r = await api("POST", "/bind", { ip: "127.0.0.1", port: BACNET_PORT, broadcast: "127.0.0.2", deviceInstance: 4194000 });
    check("binds to one address", r.status === 200 && r.json.ip === "127.0.0.1", JSON.stringify(r.json));

    r = await api("POST", "/scan", { seconds: 1 });
    const d1 = r.json && r.json.devices.find((d) => d.instance === 2001);
    check("scan finds the controller", !!d1, JSON.stringify(r.json));
    check("scan reads its name and vendor", d1 && d1.name === "PXC-FAKE-01" && /Siemens/.test(d1.vendor));

    r = await api("POST", "/scan", { seconds: 1, target: "127.0.0.3" });
    const d2 = r.json && r.json.devices.find((d) => d.instance === 2002);
    check("directed scan reaches a device by IP", !!d2 && d2.ip === "127.0.0.3", JSON.stringify(r.json));

    r = await api("POST", "/objects", { device: 2001 });
    const objs = r.json ? r.json.objects : [];
    check("object list read (segmented)", r.status === 200 && objs.length === 308 && segDev.stats.segmentsSent > 2,
      `${objs.length} points, ${segDev.stats.segmentsSent} segments`);
    const daT = objs.find((o) => o.name === "AHU3.DA-T");
    check("points carry names, values, units and descriptions", daT && daT.short === "AI" && typeof daT.value === "number" && daT.unitsText === "°F" && daT.description === "Discharge air temp" && daT.numeric && !daT.settable);
    const sfS = objs.find((o) => o.type === 3), mv = objs.find((o) => o.type === 19);
    check("binary and multi-state points included", sfS && sfS.name === "AHU3.SF-S" && sfS.value === 1 && !sfS.numeric && mv && mv.value === 2 && mv.settable);
    check("device details come with the point list", r.json.device && r.json.device.location === "Mech room 2" && r.json.device.model === "PXC Fake", JSON.stringify(r.json.device));
    const loopObj = objs.find((o) => o.type === 12);
    check("loop objects listed with their measurement", loopObj && loopObj.name === "AHU3.CLG.LOOP" && loopObj.unitsText === "°F");

    r = await api("POST", "/objects", { device: 2002 });
    check("object list read from a device that can't segment", r.status === 200 && r.json.objects.length === 68 && smallDev.stats.aborts > 0,
      `${r.json && r.json.objects.length} points, ${smallDev.stats.aborts} aborts`);

    r = await api("POST", "/read", { device: 2001, points: [
      { type: 2, instance: 10 }, { type: 2, instance: 11 }, { type: 2, instance: 12 }, { type: 0, instance: 1 },
      { type: 2, instance: 999 },
    ] });
    const v = r.json ? r.json.values : [];
    check("reads several points at once", v[0] && v[0].value === 55 && v[1].value === 4 && v[2].value === 120 && v[1].tag === 4);
    check("a missing point reports an error, not a crash", v[4] && /unknown object/.test(v[4].error));

    r = await api("POST", "/commandable", { device: 2001, points: [{ type: 2, instance: 10 }, { type: 2, instance: 11 }] });
    check("tells commandable from plain points", r.json && r.json.commandable[0] === true && r.json.commandable[1] === false, JSON.stringify(r.json));

    r = await api("POST", "/write", { device: 2001, type: 2, instance: 11, value: 6.5 });
    check("writes a gain and reads it back", r.json && r.json.ok && r.json.readBack === 6.5, JSON.stringify(r.json));

    r = await api("POST", "/write", { device: 2001, type: 2, instance: 10, value: 57, priority: 16 });
    check("writes a commandable setpoint at a priority", r.json && r.json.readBack === 57, JSON.stringify(r.json));
    r = await api("POST", "/write", { device: 2001, type: 2, instance: 10, value: null, priority: 16 });
    check("relinquish puts the original back", r.json && r.json.readBack === 55, JSON.stringify(r.json));

    r = await api("POST", "/write", { device: 2001, type: 2, instance: 11, property: 77, value: 1, tag: 4 });
    check("a refused write surfaces the device's reason", r.status === 502 && /write access denied/.test(r.json.error), JSON.stringify(r.json));

    r = await api("POST", "/write", { device: 2001, type: 2, instance: 11, value: "abc" });
    check("non-numbers are rejected before reaching the device", r.status === 400);

    r = await api("POST", "/write", { device: 2001, type: 2, instance: 11, value: 4 }, { origin: "https://evil.example" });
    check("other websites can't write", r.status === 403);

    r = await call(port, "POST", "/write", null, { origin: null });
    check("form posts without JSON are refused", r.status === 415);

    r = await api("POST", "/loop", { device: 2001, instance: 1 });
    check("loop object detail", r.json && r.json.setpoint === 55 && r.json.p === 6.5 && r.json.iUnits === "/min" && r.json.action === "direct", JSON.stringify(r.json));

    r = await api("POST", "/read", { device: 9999, points: [{ type: 2, instance: 1 }] });
    check("unknown device asks for a scan", r.status >= 400 && /Scan first/.test(r.json.error));

    // a second bridge can't take an address that's already owned
    const other = new B.BacnetClient(() => {});
    let msg = "";
    try { await other.bind({ ip: "127.0.0.1", port: BACNET_PORT }); } catch (e) { msg = e.message; }
    check("explains a port that's already taken", /already in use/.test(msg), msg);
    await other.close();
  } catch (e) {
    check(`unexpected error: ${e.stack}`, false);
  } finally {
    await client.close();
    server.close();
    await segDev.close(); await smallDev.close();
  }

  // codec spot checks
  const w = new B.Writer(); B.appValue(w, 3, -2); B.appValue(w, 2, 70000); B.appValue(w, 4, 1.5); B.appValue(w, 7, "Zoné");
  const rd = new B.Reader(w.buf());
  const vals = [B.decodeApp(rd), B.decodeApp(rd), B.decodeApp(rd), B.decodeApp(rd)].map((x) => x.value);
  check("codec round trip", vals[0] === -2 && vals[1] === 70000 && vals[2] === 1.5 && vals[3] === "Zoné", JSON.stringify(vals));
  check("broadcast address from mask", B.broadcastOf("192.168.9.4", "255.255.255.0") === "192.168.9.255");

  console.log(out.join("\n"));
  const failed = out.filter((s) => s.startsWith("FAIL")).length;
  console.log(`\n${out.length - failed}/${out.length} passed`);
  process.exit(failed ? 1 : 0);
})();
