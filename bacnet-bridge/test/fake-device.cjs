/**
 * A pretend BACnet/IP controller for testing the bridge without a job site.
 *
 *   node bacnet-bridge/test/fake-device.cjs [ip] [port] [--no-segmentation]
 *
 * Answers Who-Is, ReadProperty, ReadPropertyMultiple and WriteProperty for a
 * small Siemens-looking discharge air loop, plus a few hundred filler points
 * so the object list is too big for one packet and segmentation gets used.
 * The discharge air temperature moves towards the setpoint so a live trend
 * has something to show.
 */
"use strict";

const dgram = require("node:dgram");
const B = require("../bridge.cjs");
const { Writer, Reader, PROP } = B;

const AI = 0, AO = 1, AV = 2, BI = 3, DEV = 8, LOOP = 12;
const real = (v) => ({ tag: 4, value: v });
const str = (v) => ({ tag: 7, value: v });
const en = (v) => ({ tag: 9, value: v });

function makeDevice({ instance = 2001, segmentation = true, maxApdu = 480, fillers = 300 } = {}) {
  const objs = new Map();
  const add = (type, inst, props, commandable) => {
    const o = { type, instance: inst, props: new Map(Object.entries(props).map(([k, v]) => [Number(k), v])) };
    if (commandable) { o.pa = new Array(16).fill(null); o.rd = props[PROP.presentValue].value; }
    objs.set(`${type}:${inst}`, o);
    return o;
  };
  add(DEV, instance, { [PROP.objectName]: str("PXC-FAKE-01"), [PROP.vendorName]: str("Siemens Building Technologies"), [PROP.modelName]: str("PXC Fake"), [PROP.location]: str("Mech room 2"), [PROP.description]: str("AHU-3 controller"), [PROP.objectIdentifier]: { tag: 12, value: { type: DEV, instance } } });
  const da = add(AI, 1, { [PROP.objectName]: str("AHU3.DA-T"), [PROP.presentValue]: real(58), [PROP.units]: en(64), [PROP.description]: str("Discharge air temp") });
  const sp = add(AV, 10, { [PROP.objectName]: str("AHU3.DA-T.SP"), [PROP.presentValue]: real(55), [PROP.units]: en(64) }, true);
  const k = add(AV, 11, { [PROP.objectName]: str("AHU3.CLG.PID.Kp"), [PROP.presentValue]: real(4), [PROP.units]: en(95) });
  const tn = add(AV, 12, { [PROP.objectName]: str("AHU3.CLG.PID.Tn"), [PROP.presentValue]: real(120), [PROP.units]: en(73) });
  const vlv = add(AO, 1, { [PROP.objectName]: str("AHU3.CLG-VLV"), [PROP.presentValue]: real(40), [PROP.units]: en(98) }, true);
  add(LOOP, 1, {
    [PROP.objectName]: str("AHU3.CLG.LOOP"), [PROP.presentValue]: real(40), [PROP.outputUnits]: en(98),
    [PROP.setpoint]: real(55), [PROP.controlledVariableValue]: real(58), [PROP.controlledVariableUnits]: en(64),
    [PROP.proportionalConstant]: real(4), [PROP.proportionalConstantUnits]: en(95),
    [PROP.integralConstant]: real(0.5), [PROP.integralConstantUnits]: en(100),
    [PROP.derivativeConstant]: real(0), [PROP.derivativeConstantUnits]: en(73), [PROP.action]: en(0),
  });
  add(BI, 1, { [PROP.objectName]: str("AHU3.SF-S"), [PROP.presentValue]: en(1), [PROP.description]: str("Supply fan status") });
  add(19, 1, { [PROP.objectName]: str("AHU3.OCC-MODE"), [PROP.presentValue]: { tag: 2, value: 2 } });
  for (let i = 0; i < fillers; i++) add(AV, 1000 + i, { [PROP.objectName]: str(`AHU3.SPARE.${String(i).padStart(3, "0")}`), [PROP.presentValue]: real(i), [PROP.units]: en(95) });

  const pv = (o) => (o.pa ? (o.pa.find((x) => x !== null) ?? o.rd) : o.props.get(PROP.presentValue).value);
  const list = [...objs.values()].map((o) => ({ tag: 12, value: { type: o.type, instance: o.instance } }));

  // a crude coil: discharge air chases the setpoint, valve follows the error
  let integ = 40;
  const tick = setInterval(() => {
    const e = da.props.get(PROP.presentValue).value - pv(sp);
    const gain = k.props.get(PROP.presentValue).value, t = Math.max(1, tn.props.get(PROP.presentValue).value);
    integ = Math.min(100, Math.max(0, integ + gain * e / t));
    const out = Math.min(100, Math.max(0, gain * e + integ));
    vlv.props.get(PROP.presentValue).value = out;
    if (!vlv.pa.some((x) => x !== null)) vlv.rd = out;
    const target = 75 - 0.45 * pv(vlv);
    const cur = da.props.get(PROP.presentValue).value;
    da.props.get(PROP.presentValue).value = cur + (target - cur) * 0.08 + (Math.random() - 0.5) * 0.05;
  }, 500);
  tick.unref();

  return {
    instance, segmentation, maxApdu, objs, pv,
    read(type, inst, prop, index) {
      const o = objs.get(`${type}:${inst}`) || (type === DEV && inst === 4194303 ? objs.get(`${DEV}:${instance}`) : null);
      if (!o) return { error: [1, 31] };
      if (type === DEV && prop === PROP.objectList) {
        if (index === 0) return [{ tag: 2, value: list.length }];
        if (index != null) return index <= list.length ? [list[index - 1]] : { error: [2, 42] };
        return list;
      }
      if (index != null) {
        if (prop === PROP.priorityArray && o.pa) return index === 0 ? [{ tag: 2, value: 16 }] : [o.pa[index - 1] === null ? { tag: 0, value: null } : real(o.pa[index - 1])];
        return { error: [2, 50] };
      }
      if (prop === PROP.priorityArray && o.pa) return o.pa.map((v) => (v === null ? { tag: 0, value: null } : real(v)));
      if (prop === PROP.presentValue && o.pa) return [real(pv(o))];
      if (prop === PROP.presentValue && type === LOOP) return [real(pv(vlv))];
      if (prop === PROP.controlledVariableValue && type === LOOP) return [real(da.props.get(PROP.presentValue).value)];
      if (prop === PROP.setpoint && type === LOOP) return [real(pv(sp))];
      if (prop === PROP.proportionalConstant && type === LOOP) return [real(k.props.get(PROP.presentValue).value)];
      if (!o.props.has(prop)) return { error: [2, 32] };
      return [o.props.get(prop)];
    },
    write(type, inst, prop, value, priority) {
      const o = objs.get(`${type}:${inst}`);
      if (!o) return [1, 31];
      if (!o.props.has(prop)) return [2, 32];
      if (prop === PROP.objectName) return [2, 40];
      if (prop === PROP.presentValue && o.pa) {
        if (value.tag !== 0 && value.tag !== 4) return [2, 9];
        o.pa[(priority || 16) - 1] = value.tag === 0 ? null : value.value;
        return null;
      }
      if (value.tag === 0) return [2, 9];
      o.props.get(prop).value = value.value;
      return null;
    },
    stop() { clearInterval(tick); },
  };
}

function encodeValues(w, vals) { for (const v of vals) B.appValue(w, v.tag, v.value); }

function serve({ ip = "127.0.0.2", port = 47808, ...opts } = {}) {
  const dev = makeDevice(opts);
  const sock = dgram.createSocket("udp4");
  const outgoing = new Map();   // invokeId -> segmented reply in progress
  const stats = { rpm: 0, rp: 0, wp: 0, segmentsSent: 0, aborts: 0 };

  const sendApdu = (rinfo, apdu) => {
    const w = new Writer(); B.npdu(w, null, false); w.bytes(apdu);
    sock.send(B.frame(B.BVLC.unicast, w.buf()), rinfo.port, rinfo.address);
  };
  const sendError = (rinfo, invokeId, service, [cls, code]) => {
    const w = new Writer(); w.u8(0x50).u8(invokeId).u8(service); B.appEnum(w, cls); B.appEnum(w, code);
    sendApdu(rinfo, w.buf());
  };

  const sendAck = (rinfo, invokeId, service, body, peerAcceptsSeg) => {
    const room = dev.maxApdu - 3;
    if (body.length <= room) {
      const w = new Writer(); w.u8(0x30).u8(invokeId).u8(service).bytes(body); sendApdu(rinfo, w.buf()); return;
    }
    if (!dev.segmentation || !peerAcceptsSeg) {
      stats.aborts++;
      const w = new Writer(); w.u8(0x71).u8(invokeId).u8(4); sendApdu(rinfo, w.buf()); return;
    }
    const size = dev.maxApdu - 5, segs = [];
    for (let i = 0; i < body.length; i += size) segs.push(body.subarray(i, i + size));
    const tx = { rinfo, invokeId, service, segs, next: 0 };
    outgoing.set(invokeId, tx);
    sendSeg(tx);
  };
  const sendSeg = (tx) => {
    const i = tx.next, more = i < tx.segs.length - 1;
    const w = new Writer(); w.u8(0x38 | (more ? 0x04 : 0)).u8(tx.invokeId).u8(i & 0xff).u8(1).u8(tx.service).bytes(tx.segs[i]);
    stats.segmentsSent++;
    sendApdu(tx.rinfo, w.buf());
    if (!more) outgoing.delete(tx.invokeId);
  };

  sock.on("message", (msg, rinfo) => {
    const p = B.parsePacket(msg, rinfo);
    if (!p || !p.apdu) return;
    const a = p.apdu, type = a[0] >> 4;

    if (type === 1 && a[1] === 8) {               // Who-Is
      const r = new Reader(a, 2);
      if (!r.eof()) {
        const lo = B.readUint(r.take(B.expectCtx(r, 0).len)), hi = B.readUint(r.take(B.expectCtx(r, 1).len));
        if (dev.instance < lo || dev.instance > hi) return;
      }
      const w = new Writer(); w.u8(0x10).u8(0x00);
      B.appObjId(w, DEV, dev.instance); B.appUint(w, dev.maxApdu); B.appEnum(w, dev.segmentation ? 0 : 3); B.appUint(w, 7);
      sendApdu(rinfo, w.buf());
      return;
    }
    if (type === 4) {                             // SegmentAck
      const tx = outgoing.get(a[1]);
      if (tx && !(a[0] & 0x02) && a[2] === (tx.next & 0xff)) { tx.next++; sendSeg(tx); }
      return;
    }
    if (type !== 0) return;
    const acceptsSeg = (a[0] & 0x02) !== 0, invokeId = a[2], service = a[3];
    const r = new Reader(a, 4);
    try {
      if (service === 12) {                       // ReadProperty
        stats.rp++;
        const o = B.decodeObjId(r.take(B.expectCtx(r, 0).len));
        const prop = B.readUint(r.take(B.expectCtx(r, 1).len));
        let idx;
        if (!r.eof()) { const t = r.tag(); idx = B.readUint(r.take(t.len)); }
        const v = dev.read(o.type, o.instance, prop, idx);
        if (v.error) return sendError(rinfo, invokeId, service, v.error);
        const w = new Writer();
        const realType = o.type === DEV && o.instance === 4194303 ? dev.instance : o.instance;
        B.ctxObjId(w, 0, o.type, realType); B.ctxUint(w, 1, prop);
        if (idx != null) B.ctxUint(w, 2, idx);
        B.openTag(w, 3); encodeValues(w, v); B.closeTag(w, 3);
        return sendAck(rinfo, invokeId, service, w.buf(), acceptsSeg);
      }
      if (service === 14) {                       // ReadPropertyMultiple
        stats.rpm++;
        const w = new Writer();
        while (!r.eof()) {
          const o = B.decodeObjId(r.take(B.expectCtx(r, 0).len));
          r.tag(); // open 1
          B.ctxObjId(w, 0, o.type, o.instance); B.openTag(w, 1);
          for (;;) {
            const t = r.peek();
            if (t.close) { r.tag(); break; }
            const prop = B.readUint(r.take(B.expectCtx(r, 0).len));
            let idx; const n = r.peek();
            if (n.ctx && n.num === 1 && !n.open && !n.close) { r.tag(); idx = B.readUint(r.take(n.len)); }
            B.ctxUint(w, 2, prop); if (idx != null) B.ctxUint(w, 3, idx);
            const v = dev.read(o.type, o.instance, prop, idx);
            if (v.error) { B.openTag(w, 5); B.appEnum(w, v.error[0]); B.appEnum(w, v.error[1]); B.closeTag(w, 5); }
            else { B.openTag(w, 4); encodeValues(w, v); B.closeTag(w, 4); }
          }
          B.closeTag(w, 1);
        }
        return sendAck(rinfo, invokeId, service, w.buf(), acceptsSeg);
      }
      if (service === 15) {                       // WriteProperty
        stats.wp++;
        const o = B.decodeObjId(r.take(B.expectCtx(r, 0).len));
        const prop = B.readUint(r.take(B.expectCtx(r, 1).len));
        let t = r.tag();
        if (!t.open) { t = r.tag(); }
        const items = B.decodeUntilClose(r, 3);
        let prio;
        if (!r.eof()) { const pt = r.tag(); prio = B.readUint(r.take(pt.len)); }
        const err = dev.write(o.type, o.instance, prop, items[0], prio);
        if (err) return sendError(rinfo, invokeId, service, err);
        const w = new Writer(); w.u8(0x20).u8(invokeId).u8(service); sendApdu(rinfo, w.buf());
        return;
      }
      const w = new Writer(); w.u8(0x60).u8(invokeId).u8(9); sendApdu(rinfo, w.buf());
    } catch (e) {
      const w = new Writer(); w.u8(0x60).u8(invokeId).u8(0); sendApdu(rinfo, w.buf());
    }
  });

  return new Promise((resolve) => sock.bind(port, ip, () => resolve({
    dev, stats, close: () => new Promise((res) => { dev.stop(); sock.close(res); }),
  })));
}

module.exports = { serve, makeDevice };

if (require.main === module) {
  const [ip = "127.0.0.2", port = "47808"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  serve({ ip, port: Number(port), segmentation: !process.argv.includes("--no-segmentation") })
    .then(() => console.log(`fake controller 2001 answering on ${ip}:${port}`));
}
