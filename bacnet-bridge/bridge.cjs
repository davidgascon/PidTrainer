#!/usr/bin/env node
/**
 * Loop Lab Bridge
 *
 * A web page can't send UDP, and BACnet/IP is UDP. This small program runs on
 * the laptop that's plugged into the job-site network and does the BACnet
 * work for the Loop Lab "Live" tab. The page talks to it over plain HTTP on
 * 127.0.0.1; the bridge turns each request into real BACnet packets.
 *
 *   browser (Loop Lab) ⇄ http://127.0.0.1:47900 ⇄ bridge ⇄ UDP 47808 ⇄ controllers
 *
 * No dependencies — only Node built-ins — so it packs into a single .exe.
 *
 * Binding to one IP
 *   Only one program can own UDP 47808 on a given address. Give the network
 *   card a spare address (say 192.168.9.4 next to Desigo on .2 and ABT on
 *   .3) and bind the bridge to that. Desigo and ABT must be bound to their
 *   own addresses, not "all adapters", or Windows won't hand out .4:47808.
 *
 * Safety
 *   Only pages from the origins in ALLOWED_ORIGINS can use the bridge, so a
 *   random website open in another tab can't reach the controllers. The Host
 *   header is checked too, which blocks DNS-rebinding tricks.
 *
 * Env
 *   LOOPLAB_BRIDGE_PORT   HTTP port, default 47900
 *   LOOPLAB_ORIGINS       extra allowed origins, comma separated
 */
"use strict";

const dgram = require("node:dgram");
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

const VERSION = "1.1.0";
const HTTP_PORT = Number(process.env.LOOPLAB_BRIDGE_PORT || 47900);

const ALLOWED_ORIGINS = new Set([
  "https://pid.gasconhome.com",
  "http://localhost:5173", "http://127.0.0.1:5173",     // vite dev
  "http://localhost:4173", "http://127.0.0.1:4173",     // vite preview
  "http://localhost:8080", "http://127.0.0.1:8080",     // docker compose
  "http://localhost:3000", "http://127.0.0.1:3000",     // node server
  ...String(process.env.LOOPLAB_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
]);

/* ============================================================
   BACnet constants
   ============================================================ */

const OBJ = {
  0: ["analog-input", "AI"], 1: ["analog-output", "AO"], 2: ["analog-value", "AV"],
  3: ["binary-input", "BI"], 4: ["binary-output", "BO"], 5: ["binary-value", "BV"],
  6: ["calendar", "CAL"], 8: ["device", "DEV"], 10: ["file", "FILE"], 12: ["loop", "LOOP"],
  13: ["multi-state-input", "MI"], 14: ["multi-state-output", "MO"], 15: ["notification-class", "NC"],
  17: ["schedule", "SCH"], 19: ["multi-state-value", "MV"], 20: ["trend-log", "TL"],
  45: ["integer-value", "IV"], 46: ["large-analog-value", "LAV"], 48: ["positive-integer-value", "PIV"],
};
// The types worth reading names and values for. Binaries, schedules and
// trend logs are never a setpoint, a measurement or a tuning constant.
const NUMERIC_TYPES = new Set([0, 1, 2, 12, 45, 46, 48]);
// Everything listed in the point list (and so available for an EDE export).
const POINT_TYPES = new Set([0, 1, 2, 3, 4, 5, 12, 13, 14, 19, 45, 46, 48]);
// Types that carry a Units property.
const UNIT_TYPES = new Set([0, 1, 2, 45, 46, 48]);
// Outputs and values take writes; inputs and loops (present value) don't.
const SETTABLE_TYPES = new Set([1, 2, 4, 5, 14, 19, 45, 46, 48]);

const PROP = {
  objectIdentifier: 75, objectList: 76, objectName: 77, objectType: 79,
  presentValue: 85, priorityArray: 87, units: 117, description: 28,
  vendorName: 121, modelName: 70, vendorIdentifier: 120,
  location: 58, firmwareRevision: 44, applicationSoftwareVersion: 12,
  // Loop object
  action: 2, controlledVariableValue: 21, controlledVariableUnits: 20,
  setpoint: 108, proportionalConstant: 93, proportionalConstantUnits: 94,
  integralConstant: 49, integralConstantUnits: 50,
  derivativeConstant: 26, derivativeConstantUnits: 27, outputUnits: 82,
};

const UNITS = {
  29: "%RH", 53: "Pa", 54: "kPa", 56: "psi", 58: "inWC", 62: "°C", 63: "K", 64: "°F",
  71: "h", 72: "min", 73: "s", 77: "fpm", 84: "cfm", 85: "m³/s", 87: "L/s", 88: "L/min",
  89: "gpm", 95: "", 96: "ppm", 98: "%", 100: "/min", 101: "/s", 135: "m³/h",
};

const ERROR_CODES = {
  0: "other", 2: "configuration in progress", 5: "device busy", 9: "invalid data type",
  27: "read access denied", 31: "unknown object", 32: "unknown property",
  37: "value out of range", 40: "write access denied", 42: "invalid array index",
  44: "not COV property", 45: "optional functionality not supported",
  50: "property is not an array",
};
const ABORT_REASONS = {
  0: "other", 1: "buffer overflow", 2: "invalid APDU in this state",
  3: "preempted by higher priority task", 4: "segmentation not supported",
  9: "out of resources", 10: "window size out of range", 11: "APDU too long",
};
const REJECT_REASONS = {
  0: "other", 1: "buffer overflow", 2: "inconsistent parameters", 3: "invalid parameter data type",
  4: "invalid tag", 5: "missing required parameter", 6: "parameter out of range",
  7: "too many arguments", 8: "undefined enumeration", 9: "unrecognized service",
};

const SVC = { readProperty: 12, readPropertyMultiple: 14, writeProperty: 15 };
const WILDCARD_INSTANCE = 4194303;

/* ============================================================
   Encoding
   ============================================================ */

class Writer {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 0xff); return this; }
  u16(v) { this.b.push((v >>> 8) & 0xff, v & 0xff); return this; }
  u32(v) { this.b.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); return this; }
  bytes(a) { for (const x of a) this.b.push(x & 0xff); return this; }
  buf() { return Buffer.from(this.b); }
}

function uintBytes(v) {
  v = Math.max(0, Math.floor(v));
  if (v < 0x100) return [v];
  if (v < 0x10000) return [v >>> 8, v & 0xff];
  if (v < 0x1000000) return [(v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}
function intBytes(v) {
  v = Math.round(v);
  if (v >= -128 && v <= 127) return [v & 0xff];
  if (v >= -32768 && v <= 32767) return [(v >> 8) & 0xff, v & 0xff];
  if (v >= -8388608 && v <= 8388607) return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
  return [(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}
function tagHeader(w, num, ctx, len) {
  const b = (num << 4) | (ctx ? 0x08 : 0);
  if (len <= 4) { w.u8(b | len); return; }
  w.u8(b | 5);
  if (len <= 253) w.u8(len);
  else if (len <= 0xffff) { w.u8(254); w.u16(len); }
  else { w.u8(255); w.u32(len); }
}
const ctxUint = (w, num, v) => { const d = uintBytes(v); tagHeader(w, num, true, d.length); w.bytes(d); };
const objId = (type, inst) => (((type & 0x3ff) << 22) | (inst & 0x3fffff)) >>> 0;
const ctxObjId = (w, num, type, inst) => { tagHeader(w, num, true, 4); w.u32(objId(type, inst)); };
const appObjId = (w, type, inst) => { tagHeader(w, 12, false, 4); w.u32(objId(type, inst)); };
const appUint = (w, v) => { const d = uintBytes(v); tagHeader(w, 2, false, d.length); w.bytes(d); };
const appEnum = (w, v) => { const d = uintBytes(v); tagHeader(w, 9, false, d.length); w.bytes(d); };
const openTag = (w, num) => w.u8((num << 4) | 0x0e);
const closeTag = (w, num) => w.u8((num << 4) | 0x0f);

function appValue(w, tag, value) {
  switch (tag) {
    case 0: w.u8(0x00); break;
    case 1: w.u8(0x10 | (value ? 1 : 0)); break;
    case 2: appUint(w, value); break;
    case 3: { const d = intBytes(value); tagHeader(w, 3, false, d.length); w.bytes(d); break; }
    case 4: { const b = Buffer.alloc(4); b.writeFloatBE(Number(value)); tagHeader(w, 4, false, 4); w.bytes(b); break; }
    case 5: { const b = Buffer.alloc(8); b.writeDoubleBE(Number(value)); tagHeader(w, 5, false, 8); w.bytes(b); break; }
    case 7: { const s = Buffer.from(String(value), "utf8"); tagHeader(w, 7, false, s.length + 1); w.u8(0); w.bytes(s); break; }
    case 9: appEnum(w, value); break;
    case 12: appObjId(w, value.type, value.instance); break;
    default: throw new Error(`Writing a value of BACnet type ${tag} isn't supported`);
  }
}

/* ============================================================
   Decoding
   ============================================================ */

class Reader {
  constructor(buf, pos = 0) { this.buf = buf; this.pos = pos; }
  eof() { return this.pos >= this.buf.length; }
  u8() { if (this.pos >= this.buf.length) throw new Error("truncated packet"); return this.buf[this.pos++]; }
  u16() { const v = this.buf.readUInt16BE(this.pos); this.pos += 2; return v; }
  take(n) {
    if (this.pos + n > this.buf.length) throw new Error("truncated packet");
    const s = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return s;
  }
  tag() {
    const b = this.u8();
    let num = b >> 4;
    const ctx = (b & 0x08) !== 0;
    const lvt = b & 0x07;
    if (num === 15) num = this.u8();
    if (ctx && lvt === 6) return { num, ctx, open: true };
    if (ctx && lvt === 7) return { num, ctx, close: true };
    if (!ctx && num === 1) return { num, ctx, len: 0, bool: lvt };
    let len = lvt;
    if (lvt === 5) {
      len = this.u8();
      if (len === 254) len = this.u16();
      else if (len === 255) { len = this.buf.readUInt32BE(this.pos); this.pos += 4; }
    }
    return { num, ctx, len };
  }
  peek() { const p = this.pos; const t = this.tag(); this.pos = p; return t; }
}

const readUint = (b) => { let v = 0; for (const x of b) v = v * 256 + x; return v; };
const readInt = (b) => { let v = readUint(b); if (b.length && b[0] & 0x80) v -= 2 ** (b.length * 8); return v; };
const decodeObjId = (b) => { const v = b.readUInt32BE(0); return { type: v >>> 22, instance: v & 0x3fffff }; };

function decodeString(b) {
  if (!b.length) return "";
  const cs = b[0], body = b.subarray(1);
  if (cs === 0) return body.toString("utf8");
  if (cs === 4) { const s = Buffer.from(body); s.swap16(); return s.toString("utf16le"); }
  return body.toString("latin1");
}

function decodeAppBody(t, r) {
  switch (t.num) {
    case 0: return { tag: 0, value: null };
    case 1: return { tag: 1, value: !!t.bool };
    case 2: return { tag: 2, value: readUint(r.take(t.len)) };
    case 3: return { tag: 3, value: readInt(r.take(t.len)) };
    case 4: return { tag: 4, value: r.take(4).readFloatBE(0) };
    case 5: return { tag: 5, value: r.take(8).readDoubleBE(0) };
    case 6: return { tag: 6, value: r.take(t.len).toString("hex") };
    case 7: return { tag: 7, value: decodeString(r.take(t.len)) };
    case 8: {
      const b = r.take(t.len), unused = b[0] || 0, bits = [];
      for (let i = 1; i < b.length; i++) for (let j = 7; j >= 0; j--) bits.push(!!(b[i] & (1 << j)));
      if (unused) bits.length -= unused;
      return { tag: 8, value: bits };
    }
    case 9: return { tag: 9, value: readUint(r.take(t.len)) };
    case 10: { const b = r.take(4); return { tag: 10, value: `${b[0] === 255 ? "*" : 1900 + b[0]}-${b[1]}-${b[2]}` }; }
    case 11: { const b = r.take(4); return { tag: 11, value: `${b[0]}:${String(b[1]).padStart(2, "0")}:${String(b[2]).padStart(2, "0")}` }; }
    case 12: return { tag: 12, value: decodeObjId(r.take(4)) };
    default: return { tag: t.num, value: r.take(t.len).toString("hex") };
  }
}

function decodeApp(r) {
  const t = r.tag();
  if (t.ctx) throw new Error(`expected an application tag, got context ${t.num}`);
  return decodeAppBody(t, r);
}

// Read everything up to the closing tag `num`. Constructed values (a
// setpoint reference, a priority array) come back as nested lists.
function decodeUntilClose(r, num) {
  const items = [];
  for (;;) {
    const t = r.tag();
    if (t.close) { if (t.num === num) return items; throw new Error("mismatched closing tag"); }
    if (t.open) items.push({ ctx: t.num, items: decodeUntilClose(r, t.num) });
    else if (t.ctx) items.push({ ctx: t.num, raw: r.take(t.len).toString("hex") });
    else items.push(decodeAppBody(t, r));
  }
}

// One value from a property's value list. Most properties hold exactly one
// primitive; anything else is returned as a list so nothing is lost.
const single = (items) => (items.length === 1 && "tag" in items[0] ? items[0] : { tag: "list", value: items });

function expectCtx(r, num) {
  const t = r.tag();
  if (!t.ctx || t.num !== num || t.open || t.close) throw new Error(`expected context tag ${num}`);
  return t;
}

function decodeReadPropertyAck(data) {
  const r = new Reader(data);
  const o = decodeObjId(r.take(expectCtx(r, 0).len));
  const property = readUint(r.take(expectCtx(r, 1).len));
  let index;
  let t = r.peek();
  if (t.ctx && t.num === 2 && !t.open) { r.tag(); index = readUint(r.take(t.len)); }
  t = r.tag();
  if (!t.open || t.num !== 3) throw new Error("expected property value");
  return { ...o, property, index, items: decodeUntilClose(r, 3) };
}

function decodeRpmAck(data) {
  const r = new Reader(data);
  const out = [];
  while (!r.eof()) {
    const o = decodeObjId(r.take(expectCtx(r, 0).len));
    let t = r.tag();
    if (!t.open || t.num !== 1) throw new Error("expected result list");
    const props = [];
    for (;;) {
      t = r.peek();
      if (t.close && t.num === 1) { r.tag(); break; }
      const property = readUint(r.take(expectCtx(r, 2).len));
      let index;
      t = r.peek();
      if (t.ctx && t.num === 3 && !t.open && !t.close) { r.tag(); index = readUint(r.take(t.len)); }
      t = r.tag();
      if (t.open && t.num === 4) props.push({ property, index, items: decodeUntilClose(r, 4) });
      else if (t.open && t.num === 5) {
        const cls = decodeApp(r).value, code = decodeApp(r).value;
        r.tag(); // close 5
        props.push({ property, index, error: { cls, code, text: ERROR_CODES[code] || `error code ${code}` } });
      } else throw new Error("expected value or error");
    }
    out.push({ ...o, props });
  }
  return out;
}

/* ============================================================
   Packet framing: BVLC + NPDU
   ============================================================ */

// BVLC function codes
const BVLC = { result: 0x00, forwarded: 0x04, registerFD: 0x05, distribute: 0x09, unicast: 0x0a, broadcast: 0x0b };

function npdu(w, addr, expectReply) {
  w.u8(0x01);
  if (addr && addr.net != null) {
    w.u8(0x20 | (expectReply ? 0x04 : 0));
    w.u16(addr.net);
    const adr = addr.adr || [];
    w.u8(adr.length); w.bytes(adr);
    w.u8(0xff); // hop count
  } else w.u8(expectReply ? 0x04 : 0);
}

function frame(fn, body) {
  const w = new Writer();
  w.u8(0x81).u8(fn).u16(body.length + 4).bytes(body);
  return w.buf();
}

function parsePacket(msg, rinfo) {
  if (msg.length < 4 || msg[0] !== 0x81) return null;
  const fn = msg[1];
  let pos = 4, src = { ip: rinfo.address, port: rinfo.port };
  if (fn === BVLC.forwarded) {
    src = { ip: `${msg[4]}.${msg[5]}.${msg[6]}.${msg[7]}`, port: msg.readUInt16BE(8) };
    pos = 10;
  } else if (fn === BVLC.result) {
    return { bvlcResult: msg.length >= 6 ? msg.readUInt16BE(4) : 0, src };
  } else if (fn !== BVLC.unicast && fn !== BVLC.broadcast) return null;

  const r = new Reader(msg, pos);
  if (r.u8() !== 0x01) return null;
  const ctl = r.u8();
  if (ctl & 0x80) return null;            // network-layer message, not for us
  if (ctl & 0x20) { r.u16(); const l = r.u8(); r.take(l); }
  if (ctl & 0x08) { src.net = r.u16(); const l = r.u8(); src.adr = [...r.take(l)]; }
  if (ctl & 0x20) r.u8();                 // hop count
  return { src, apdu: msg.subarray(r.pos) };
}

/* ============================================================
   The BACnet client
   ============================================================ */

class BacnetClient {
  constructor(log) {
    this.log = log;
    this.sock = null;
    this.devices = new Map();             // instance -> device
    this.pending = new Map();             // invokeId -> transaction
    this.nextInvoke = Math.floor(Math.random() * 256);
    this.iAmListeners = new Set();
    this.queues = new Map();              // one request at a time per device
    this.timeout = 3000;
    this.retries = 2;
  }

  get bound() { return !!this.sock; }

  async bind({ ip, port = 47808, broadcast, deviceInstance = 4194000, bbmd }) {
    await this.close();
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: false });
    await new Promise((resolve, reject) => {
      const onErr = (e) => { sock.close(); reject(e); };
      sock.once("error", onErr);
      sock.bind({ address: ip, port, exclusive: true }, () => { sock.off("error", onErr); resolve(); });
    }).catch((e) => {
      if (e.code === "EADDRINUSE") {
        throw new Error(`${ip}:${port} is already in use. Another BACnet tool (Desigo, ABT, Workbench, YABE) is probably bound to this address or to all adapters. Bind that tool to its own IP, or give this one a spare address.`);
      }
      if (e.code === "EADDRNOTAVAIL") throw new Error(`${ip} isn't an address on this computer. Add it to the network adapter first.`);
      throw e;
    });
    sock.setBroadcast(true);
    sock.on("message", (m, ri) => this.onMessage(m, ri));
    sock.on("error", (e) => this.log(`socket error: ${e.message}`));
    this.sock = sock;
    this.ip = ip; this.port = port;
    this.broadcast = broadcast || broadcastFor(ip) || "255.255.255.255";
    this.deviceInstance = deviceInstance;
    this.devices.clear();
    this.bbmd = null;
    if (bbmd) await this.registerForeign(bbmd);
    this.log(`bound to ${ip}:${port}, broadcasting to ${this.broadcast}${this.bbmd ? `, foreign device of ${this.bbmd.ip}:${this.bbmd.port}` : ""}`);
  }

  async close() {
    clearInterval(this.fdTimer);
    for (const [, tx] of this.pending) { clearTimeout(tx.timer); tx.reject(new Error("bridge unbound")); }
    this.pending.clear();
    if (this.sock) { const s = this.sock; this.sock = null; await new Promise((r) => s.close(r)); }
  }

  // Joining a BBMD as a foreign device lets a laptop on one subnet see
  // broadcasts from another. Registration lapses after the TTL, so renew.
  async registerForeign(spec) {
    const [host, p] = String(spec).split(":");
    this.bbmd = { ip: host, port: Number(p) || 47808 };
    const send = () => {
      const w = new Writer(); w.u16(300);
      this.sock && this.sock.send(frame(BVLC.registerFD, w.buf()), this.bbmd.port, this.bbmd.ip);
    };
    send();
    this.fdTimer = setInterval(send, 240_000);
  }

  sendTo(addr, buf) {
    if (!this.sock) throw new Error("The bridge isn't bound to a network address yet.");
    this.sock.send(buf, addr.port, addr.ip);
  }

  onMessage(msg, rinfo) {
    let p;
    try { p = parsePacket(msg, rinfo); } catch { return; }
    if (!p || !p.apdu || !p.apdu.length) return;
    const a = p.apdu, type = a[0] >> 4;
    try {
      if (type === 1) this.onUnconfirmed(a, p.src);
      else if (type === 0) this.onConfirmedRequest(a, p.src);
      else this.onReply(type, a, p.src);
    } catch (e) {
      this.log(`couldn't parse a packet from ${p.src.ip}: ${e.message}`);
    }
  }

  onUnconfirmed(a, src) {
    if (a[1] === 0) {               // I-Am
      const r = new Reader(a, 2);
      const id = decodeApp(r).value;
      if (!id || id.type !== 8) return;
      const maxApdu = decodeApp(r).value, segmentation = decodeApp(r).value, vendorId = decodeApp(r).value;
      const d = this.devices.get(id.instance) || {};
      Object.assign(d, { instance: id.instance, addr: src, maxApdu, segmentation, vendorId, seen: Date.now() });
      this.devices.set(id.instance, d);
      for (const f of this.iAmListeners) f(d);
    }
  }

  // We're a client, but be polite: tell anyone asking that we don't serve.
  onConfirmedRequest(a, src) {
    const invokeId = a[2];
    const seg = a[0] & 0x08;
    if (seg) return;
    const w = new Writer(); npdu(w, src, false);
    w.u8(0x60).u8(invokeId).u8(9);  // reject: unrecognized service
    this.sendTo(src, frame(BVLC.unicast, w.buf()));
  }

  onReply(type, a, src) {
    const invokeId = a[1];
    const tx = this.pending.get(invokeId);
    if (!tx) return;
    if (tx.addr.ip !== src.ip) return;

    if (type === 2) return this.finish(tx, null, Buffer.alloc(0));                     // simple ack
    if (type === 3) {                                                                  // complex ack
      const segmented = (a[0] & 0x08) !== 0, more = (a[0] & 0x04) !== 0;
      if (!segmented) return this.finish(tx, null, a.subarray(3));
      const seq = a[2];
      const body = a.subarray(5);
      tx.segs = tx.segs || [];
      tx.expect = tx.expect || 0;
      if (seq !== tx.expect) { this.segmentAck(tx, (tx.expect - 1) & 0xff, true); return; }
      tx.segs.push(body);
      tx.expect = (tx.expect + 1) & 0xff;
      this.segmentAck(tx, seq, false);
      if (more) { this.armTimer(tx); return; }
      return this.finish(tx, null, Buffer.concat(tx.segs));
    }
    if (type === 5) {                                                                  // error
      const r = new Reader(a, 3);
      let cls = -1, code = -1;
      try { cls = decodeApp(r).value; code = decodeApp(r).value; } catch {}
      return this.finish(tx, bacError(`${ERROR_CODES[code] || `error ${cls}/${code}`}`, "error", code));
    }
    if (type === 6) return this.finish(tx, bacError(`request rejected: ${REJECT_REASONS[a[2]] || a[2]}`, "reject", a[2]));
    if (type === 7) return this.finish(tx, bacError(`request aborted: ${ABORT_REASONS[a[2]] || a[2]}`, "abort", a[2]));
  }

  segmentAck(tx, seq, nak) {
    const w = new Writer(); npdu(w, tx.addr, false);
    w.u8(0x40 | (nak ? 0x02 : 0)).u8(tx.invokeId).u8(seq).u8(1);
    this.sendTo(tx.addr, frame(BVLC.unicast, w.buf()));
  }

  finish(tx, err, data) {
    clearTimeout(tx.timer);
    this.pending.delete(tx.invokeId);
    err ? tx.reject(err) : tx.resolve(data);
  }

  armTimer(tx) {
    clearTimeout(tx.timer);
    tx.timer = setTimeout(() => {
      if (tx.segs && tx.segs.length) { this.finish(tx, bacError("segmented reply stopped arriving", "timeout")); return; }
      if (tx.tries++ < this.retries) { this.sendTo(tx.addr, tx.packet); this.armTimer(tx); return; }
      this.finish(tx, bacError(`no answer from ${tx.addr.ip}${tx.addr.net != null ? ` (network ${tx.addr.net})` : ""}`, "timeout"));
    }, this.timeout);
  }

  allocInvoke() {
    for (let i = 0; i < 256; i++) {
      const id = this.nextInvoke; this.nextInvoke = (this.nextInvoke + 1) & 0xff;
      if (!this.pending.has(id)) return id;
    }
    throw new Error("too many requests in flight");
  }

  confirmed(addr, service, body) {
    return new Promise((resolve, reject) => {
      const invokeId = this.allocInvoke();
      const w = new Writer();
      npdu(w, addr, true);
      // segmented response accepted, up to 64 segments of 1476 bytes
      w.u8(0x02).u8(0x65).u8(invokeId).u8(service).bytes(body);
      const tx = { invokeId, addr, packet: frame(BVLC.unicast, w.buf()), tries: 0, resolve, reject };
      this.pending.set(invokeId, tx);
      try { this.sendTo(addr, tx.packet); } catch (e) { this.pending.delete(invokeId); reject(e); return; }
      this.armTimer(tx);
    });
  }

  // Field controllers are small. One outstanding request each keeps them happy.
  queued(key, fn) {
    const prev = this.queues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.queues.set(key, next.catch(() => {}));
    return next;
  }

  device(instance) {
    const d = this.devices.get(Number(instance));
    if (!d) throw new Error(`Device ${instance} hasn't been found. Scan first.`);
    return d;
  }

  /* ---------- discovery ---------- */

  whoIs(low, high, target) {
    const w = new Writer();
    // global broadcast, so devices behind routers (MS/TP trunks) answer too
    w.u8(0x01).u8(0x20).u16(0xffff).u8(0).u8(0xff);
    w.u8(0x10).u8(0x08);
    if (low != null && high != null) { ctxUint(w, 0, low); ctxUint(w, 1, high); }
    const body = w.buf();
    if (target) { this.sendTo({ ip: target, port: this.port }, frame(BVLC.unicast, body)); return; }
    if (this.bbmd) this.sendTo(this.bbmd, frame(BVLC.distribute, body));
    else this.sendTo({ ip: this.broadcast, port: this.port }, frame(BVLC.broadcast, body));
  }

  async scan({ seconds = 3, low, high, target } = {}) {
    const found = new Set();
    const f = (d) => found.add(d.instance);
    this.iAmListeners.add(f);
    try {
      this.whoIs(low, high, target);
      await sleep(400); this.whoIs(low, high, target);   // UDP drops; ask twice
      // A directed probe gets an answer even where I-Am broadcasts don't
      // make it back, e.g. across a router or with a picky firewall.
      if (target) await this.probe(target).catch(() => {});
      await sleep(Math.max(0, seconds * 1000 - 400));
    } finally { this.iAmListeners.delete(f); }
    const list = [...found].map((i) => this.devices.get(i));
    await mapLimit(list, 4, (d) => this.describe(d).catch(() => {}));
    return list.sort((a, b) => a.instance - b.instance);
  }

  // Ask an address which device it is, using the wildcard device instance.
  async probe(ip) {
    const addr = { ip, port: this.port };
    const w = new Writer();
    ctxObjId(w, 0, 8, WILDCARD_INSTANCE); ctxUint(w, 1, PROP.objectIdentifier);
    const ack = decodeReadPropertyAck(await this.confirmed(addr, SVC.readProperty, w.buf()));
    const id = single(ack.items).value;
    if (!id || id.type !== 8) return null;
    const d = this.devices.get(id.instance) || { instance: id.instance, maxApdu: 480, segmentation: 3 };
    d.addr = addr; d.seen = Date.now();
    this.devices.set(id.instance, d);
    for (const f of this.iAmListeners) f(d);
    return d;
  }

  async describe(d) {
    const vals = await this.readMany(d, [
      { type: 8, instance: d.instance, property: PROP.objectName },
      { type: 8, instance: d.instance, property: PROP.vendorName },
      { type: 8, instance: d.instance, property: PROP.modelName },
    ]);
    d.name = vals[0].value ?? null; d.vendor = vals[1].value ?? null; d.model = vals[2].value ?? null;
  }

  /* ---------- reading ---------- */

  readProperty(d, type, instance, property, index) {
    const w = new Writer();
    ctxObjId(w, 0, type, instance); ctxUint(w, 1, property);
    if (index != null) ctxUint(w, 2, index);
    return this.queued(d.instance, () => this.confirmed(d.addr, SVC.readProperty, w.buf()))
      .then(decodeReadPropertyAck);
  }

  rpm(d, refs) {
    const w = new Writer();
    const byObj = new Map();
    for (const r of refs) {
      const k = `${r.type}:${r.instance}`;
      if (!byObj.has(k)) byObj.set(k, []);
      byObj.get(k).push(r);
    }
    for (const list of byObj.values()) {
      ctxObjId(w, 0, list[0].type, list[0].instance);
      openTag(w, 1);
      for (const r of list) { ctxUint(w, 0, r.property); if (r.index != null) ctxUint(w, 1, r.index); }
      closeTag(w, 1);
    }
    return this.queued(d.instance, () => this.confirmed(d.addr, SVC.readPropertyMultiple, w.buf()))
      .then(decodeRpmAck);
  }

  // Responses must fit the device's buffer unless it can segment.
  batchSize(d, perItem) {
    const canSegment = d.segmentation === 0 || d.segmentation === 1;
    if (canSegment) return 25;
    return Math.max(1, Math.min(25, Math.floor(((d.maxApdu || 480) - 16) / perItem)));
  }

  // Read a list of properties, any objects. Uses ReadPropertyMultiple when
  // the device has it and falls back to one ReadProperty at a time.
  async readMany(d, refs, perItem = 24) {
    const out = new Array(refs.length);
    const one = async (i) => {
      const r = refs[i];
      try {
        const ack = await this.readProperty(d, r.type, r.instance, r.property, r.index);
        out[i] = single(ack.items);
      } catch (e) { out[i] = { error: e.message }; }
    };
    if (d.noRpm) { for (let i = 0; i < refs.length; i++) await one(i); return out; }

    const size = this.batchSize(d, perItem);
    for (let s = 0; s < refs.length; s += size) {
      const chunk = refs.slice(s, s + size);
      try {
        const res = await this.rpm(d, chunk);
        const flat = [];
        for (const o of res) for (const p of o.props) flat.push({ o, p });
        chunk.forEach((r, j) => {
          const hit = flat.find((f) => f.o.type === r.type && f.o.instance === r.instance &&
            f.p.property === r.property && (r.index == null || f.p.index === r.index) && !f.used);
          if (!hit) { out[s + j] = { error: "missing from reply" }; return; }
          hit.used = true;
          out[s + j] = hit.p.error ? { error: hit.p.error.text } : single(hit.p.items);
        });
      } catch (e) {
        if (e.kind === "reject" && e.code === 9) { d.noRpm = true; for (let j = 0; j < chunk.length; j++) await one(s + j); }
        else if (e.kind === "abort" && chunk.length > 1) {
          // Reply too big for the device. Retry this chunk in smaller pieces.
          const smaller = { ...d, maxApdu: Math.floor(((d.maxApdu || 480) - 16) / 2) + 16, segmentation: 3 };
          const half = await this.readMany(smaller, chunk, perItem * 2);
          half.forEach((v, j) => { out[s + j] = v; });
        } else if (e.kind === "abort") {
          await one(s);
        } else if (e.kind === "error" || e.kind === "reject") {
          for (let j = 0; j < chunk.length; j++) await one(s + j);
        } else throw e;
      }
    }
    return out;
  }

  async objectList(d) {
    // Small lists come back whole. Big ones overflow devices that can't
    // segment, so fall back to reading the array one slot at a time.
    try {
      const ack = await this.readProperty(d, 8, d.instance, PROP.objectList);
      const ids = ack.items.filter((x) => x.tag === 12).map((x) => x.value);
      if (ids.length) return ids;
    } catch (e) {
      if (e.kind === "timeout") throw e;
    }
    const lenAck = await this.readProperty(d, 8, d.instance, PROP.objectList, 0);
    const n = single(lenAck.items).value;
    const refs = [];
    for (let i = 1; i <= n; i++) refs.push({ type: 8, instance: d.instance, property: PROP.objectList, index: i });
    const vals = await this.readMany(d, refs, 12);
    return vals.filter((v) => v && v.tag === 12).map((v) => v.value);
  }

  // Every point an engineer would care about: analog, binary, multi-state,
  // integer and loop objects. Name, present value, units and description,
  // which is what the Live tab's picker and an EDE export both need.
  async objects(d) {
    const ids = await this.objectList(d);
    const wanted = ids.filter((o) => POINT_TYPES.has(o.type));
    const plan = (t) => [
      PROP.objectName,
      t === 12 ? PROP.controlledVariableValue : PROP.presentValue,
      PROP.description,
      ...(t === 12 ? [PROP.controlledVariableUnits] : UNIT_TYPES.has(t) ? [PROP.units] : []),
    ];
    const refs = [];
    for (const o of wanted) for (const p of plan(o.type)) refs.push({ type: o.type, instance: o.instance, property: p });
    const vals = await this.readMany(d, refs, 60);
    let k = 0;
    const ok = (v) => v && !v.error;
    const objects = wanted.map((o) => {
      const n = plan(o.type).length;
      const [name, pv, desc, units] = vals.slice(k, k + n); k += n;
      return {
        type: o.type, instance: o.instance,
        typeName: (OBJ[o.type] || [`type-${o.type}`])[0], short: (OBJ[o.type] || [`T${o.type}`])[1],
        name: ok(name) ? name.value : `${(OBJ[o.type] || ["obj"])[1]}-${o.instance}`,
        value: ok(pv) ? pv.value : null,
        description: ok(desc) && typeof desc.value === "string" ? desc.value : "",
        units: ok(units) ? units.value : null,
        unitsText: ok(units) ? (UNITS[units.value] ?? `units ${units.value}`) : "",
        numeric: NUMERIC_TYPES.has(o.type),
        settable: SETTABLE_TYPES.has(o.type),
      };
    });

    const dp = [PROP.objectName, PROP.vendorName, PROP.modelName, PROP.description, PROP.location,
      PROP.firmwareRevision, PROP.applicationSoftwareVersion];
    const dv = await this.readMany(d, dp.map((p) => ({ type: 8, instance: d.instance, property: p }))).catch(() => []);
    const dval = (i) => (ok(dv[i]) && typeof dv[i].value === "string" ? dv[i].value : "");
    const device = {
      ...describeDevice(d),
      name: dval(0) || d.name || null, vendor: dval(1) || d.vendor || null, model: dval(2) || d.model || null,
      description: dval(3), location: dval(4), firmware: dval(5), application: dval(6),
    };
    return { objects, total: ids.length, device };
  }

  // Loop objects carry the whole PID in one place. Read the parts we map.
  async loopDetail(d, instance) {
    const props = [
      PROP.setpoint, PROP.controlledVariableValue, PROP.controlledVariableUnits, PROP.presentValue,
      PROP.outputUnits, PROP.proportionalConstant, PROP.proportionalConstantUnits,
      PROP.integralConstant, PROP.integralConstantUnits, PROP.derivativeConstant,
      PROP.derivativeConstantUnits, PROP.action, PROP.objectName,
    ];
    const vals = await this.readMany(d, props.map((p) => ({ type: 12, instance, property: p })));
    const o = {};
    props.forEach((p, i) => { o[p] = vals[i]; });
    return o;
  }

  async isCommandable(d, type, instance) {
    try { await this.readProperty(d, type, instance, PROP.priorityArray, 0); return true; }
    catch { return false; }
  }

  /* ---------- writing ---------- */

  async write(d, { type, instance, property = PROP.presentValue, index, tag, value, priority }) {
    const w = new Writer();
    ctxObjId(w, 0, type, instance); ctxUint(w, 1, property);
    if (index != null) ctxUint(w, 2, index);
    openTag(w, 3); appValue(w, value === null ? 0 : tag, value); closeTag(w, 3);
    if (priority != null) ctxUint(w, 4, priority);
    await this.queued(d.instance, () => this.confirmed(d.addr, SVC.writeProperty, w.buf()));
  }
}

function bacError(message, kind, code) {
  const e = new Error(message); e.kind = kind; e.code = code; return e;
}

/* ============================================================
   Helpers
   ============================================================ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mapLimit(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  }));
}

function interfaces() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== "IPv4" && a.family !== 4) continue;
      out.push({ name, address: a.address, netmask: a.netmask, broadcast: broadcastOf(a.address, a.netmask), internal: a.internal });
    }
  }
  return out;
}

function broadcastOf(ip, mask) {
  const p = ip.split(".").map(Number), m = mask.split(".").map(Number);
  if (p.length !== 4 || m.length !== 4) return null;
  return p.map((x, i) => (x & m[i]) | (~m[i] & 255)).join(".");
}
function broadcastFor(ip) {
  const hit = interfaces().find((a) => a.address === ip);
  return hit ? hit.broadcast : null;
}

const describeDevice = (d) => ({
  instance: d.instance, ip: d.addr.ip, port: d.addr.port,
  network: d.addr.net ?? null, mac: d.addr.adr ? d.addr.adr.map((b) => b.toString(16).padStart(2, "0")).join(":") : null,
  name: d.name ?? null, vendor: d.vendor ?? null, model: d.model ?? null,
  vendorId: d.vendorId ?? null, maxApdu: d.maxApdu ?? null, segmentation: d.segmentation ?? null,
});

/* ============================================================
   Config
   ============================================================ */

const CONFIG_DIR = path.join(process.env.APPDATA || path.join(os.homedir(), ".config"), "LoopLabBridge");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch { return {}; }
}
function saveConfig(c) {
  try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2)); }
  catch (e) { console.log(`couldn't save settings: ${e.message}`); }
}

/* ============================================================
   HTTP API
   ============================================================ */

function createServer({ client, log, config, persist = true }) {
  let lastError = null;

  const routes = {
    "GET /status": async () => ({
      version: VERSION, bound: client.bound,
      ip: client.ip || null, port: client.port || null, broadcast: client.bound ? client.broadcast : null,
      deviceInstance: client.deviceInstance ?? config.deviceInstance ?? 4194000,
      bbmd: config.bbmd || null, saved: { ip: config.ip || null, port: config.port || 47808 },
      lastError, interfaces: interfaces().filter((a) => !a.internal),
      devices: [...client.devices.values()].map(describeDevice),
    }),

    "POST /bind": async (b) => {
      const ip = String(b.ip || "").trim();
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw httpError(400, "Pick an IPv4 address to bind to.");
      const port = Number(b.port) || 47808;
      const deviceInstance = clampInt(b.deviceInstance ?? config.deviceInstance ?? 4194000, 0, 4194302);
      const bbmd = b.bbmd ? String(b.bbmd).trim() : "";
      await client.bind({ ip, port, deviceInstance, broadcast: b.broadcast || undefined, bbmd: bbmd || undefined });
      Object.assign(config, { ip, port, deviceInstance, bbmd: bbmd || null });
      if (persist) saveConfig(config);
      return { ok: true, ip, port, broadcast: client.broadcast };
    },

    "POST /unbind": async () => { await client.close(); return { ok: true }; },

    "POST /scan": async (b) => {
      const seconds = Math.min(15, Math.max(1, Number(b.seconds) || 3));
      const low = b.low != null && b.low !== "" ? clampInt(b.low, 0, 4194302) : undefined;
      const high = b.high != null && b.high !== "" ? clampInt(b.high, 0, 4194302) : undefined;
      const target = b.target ? String(b.target).trim() : undefined;
      log(`scanning${target ? ` ${target}` : ""}${low != null ? ` instances ${low}-${high}` : ""} for ${seconds} s`);
      const list = await client.scan({ seconds, low, high, target });
      log(`found ${list.length} device${list.length === 1 ? "" : "s"}`);
      return { devices: list.map(describeDevice) };
    },

    "POST /objects": async (b) => {
      const d = client.device(b.device);
      log(`reading the object list of device ${d.instance}`);
      const r = await client.objects(d);
      log(`device ${d.instance}: ${r.objects.length} points of ${r.total} objects`);
      return r;
    },

    "POST /loop": async (b) => {
      const d = client.device(b.device);
      const raw = await client.loopDetail(d, clampInt(b.instance, 0, 4194302));
      const v = (p) => (raw[p] && !raw[p].error ? raw[p].value : null);
      return {
        name: v(PROP.objectName), setpoint: v(PROP.setpoint), cv: v(PROP.controlledVariableValue),
        cvUnits: UNITS[v(PROP.controlledVariableUnits)] ?? "", output: v(PROP.presentValue), outputUnits: UNITS[v(PROP.outputUnits)] ?? "",
        p: v(PROP.proportionalConstant), pUnits: UNITS[v(PROP.proportionalConstantUnits)] ?? "",
        i: v(PROP.integralConstant), iUnits: UNITS[v(PROP.integralConstantUnits)] ?? "",
        d: v(PROP.derivativeConstant), dUnits: UNITS[v(PROP.derivativeConstantUnits)] ?? "",
        action: v(PROP.action) === 1 ? "reverse" : v(PROP.action) === 0 ? "direct" : null,
      };
    },

    "POST /read": async (b) => {
      const d = client.device(b.device);
      const pts = (Array.isArray(b.points) ? b.points : []).slice(0, 50).map(refOf);
      const vals = await client.readMany(d, pts);
      return { values: vals.map((v) => (v.error ? { error: v.error } : { value: v.value, tag: v.tag })), at: Date.now() };
    },

    "POST /commandable": async (b) => {
      const d = client.device(b.device);
      const pts = (Array.isArray(b.points) ? b.points : []).slice(0, 20).map(refOf);
      const out = [];
      for (const p of pts) out.push(p.property === PROP.presentValue ? await client.isCommandable(d, p.type, p.instance) : false);
      return { commandable: out };
    },

    "POST /write": async (b) => {
      const d = client.device(b.device);
      const ref = refOf(b);
      const priority = b.priority == null || b.priority === "" ? undefined : clampInt(b.priority, 1, 16);
      let value = b.value === null ? null : Number(b.value);
      if (value !== null && !Number.isFinite(value)) throw httpError(400, "That isn't a number.");
      let tag = b.tag;
      if (value !== null && (tag == null || typeof tag !== "number")) {
        // Write back in whatever type the point already holds.
        const cur = (await client.readMany(d, [ref]))[0];
        if (cur.error) throw httpError(502, `couldn't read the point before writing: ${cur.error}`);
        tag = cur.tag;
      }
      if (value === null && priority == null) throw httpError(400, "Relinquishing needs a priority.");
      if (value !== null && ![2, 3, 4, 5, 9].includes(tag)) throw httpError(400, `This point holds a BACnet type ${tag} value, which the bridge doesn't write.`);
      log(`write device ${d.instance} ${(OBJ[ref.type] || ["?", "?"])[1]}-${ref.instance} property ${ref.property} = ${value === null ? "relinquish" : value}${priority ? ` @${priority}` : ""}`);
      await client.write(d, { ...ref, tag, value, priority });
      const back = (await client.readMany(d, [ref]))[0];
      return { ok: true, readBack: back.error ? null : back.value, readError: back.error || null };
    },
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const host = String(req.headers.host || "");
    // Only answer to our own name. A rebinding attack arrives with some
    // other hostname in Host even though it lands on 127.0.0.1.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) { res.writeHead(403).end(); return; }
    const allowed = !origin || ALLOWED_ORIGINS.has(origin);
    if (origin && allowed) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Max-Age", "600");
      // Chrome's private/local network access preflight
      if (req.headers["access-control-request-private-network"]) res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    if (!allowed) { send(res, 403, { error: `Origin ${origin} isn't allowed to use the bridge.` }); return; }
    if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }

    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Loop Lab Bridge ${VERSION} is running.\nOpen https://pid.gasconhome.com and go to the Live tab.\n`);
      return;
    }
    const fn = routes[`${req.method} ${url.pathname}`];
    if (!fn) { send(res, 404, { error: "not found" }); return; }
    // State-changing calls must come from a page, never from a bare request
    // a link or an image tag could trigger.
    if (req.method === "POST" && !String(req.headers["content-type"] || "").includes("application/json")) {
      send(res, 415, { error: "JSON only" }); return;
    }
    try {
      const body = req.method === "POST" ? await readJson(req) : {};
      send(res, 200, await fn(body));
    } catch (e) {
      lastError = e.message;
      if (!e.status) log(`error: ${e.message}`);
      send(res, e.status || (e.kind === "timeout" ? 504 : 502), { error: e.message });
    }
  });
  return server;
}

function refOf(p) {
  return {
    type: clampInt(p.type, 0, 1023), instance: clampInt(p.instance, 0, 4194303),
    property: p.property == null ? PROP.presentValue : clampInt(p.property, 0, 4194303),
    index: p.index == null ? undefined : clampInt(p.index, 0, 0xffffffff),
  };
}
function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) throw httpError(400, `${v} isn't a number`);
  return Math.min(hi, Math.max(lo, n));
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on("data", (c) => { n += c.length; if (n > 1e6) { reject(httpError(413, "too big")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(httpError(400, "bad JSON")); }
    });
    req.on("error", reject);
  });
}

/* ============================================================
   Main
   ============================================================ */

async function main() {
  if (process.argv.includes("--version")) { console.log(VERSION); return; }
  const stamp = () => new Date().toLocaleTimeString();
  const log = (m) => console.log(`${stamp()}  ${m}`);
  const config = loadConfig();
  const client = new BacnetClient(log);
  const server = createServer({ client, log, config });

  console.log(`\n  Loop Lab Bridge ${VERSION}\n  ──────────────────────`);
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") console.log(`\n  Port ${HTTP_PORT} is taken. Is the bridge already running in another window?\n`);
    else console.log(`\n  ${e.message}\n`);
    process.exitCode = 1;
  });
  server.listen(HTTP_PORT, "127.0.0.1", async () => {
    console.log(`  Listening for Loop Lab on http://127.0.0.1:${HTTP_PORT}`);
    console.log(`  Open https://pid.gasconhome.com, go to the Live tab, and pick a network address.`);
    console.log(`  Leave this window open while you work. Close it to stop.\n`);
    const ifs = interfaces().filter((a) => !a.internal);
    if (ifs.length) {
      console.log("  Addresses on this computer:");
      for (const a of ifs) console.log(`    ${a.address.padEnd(16)} ${a.name}`);
      console.log("");
    }
    if (config.ip) {
      try { await client.bind({ ip: config.ip, port: config.port || 47808, deviceInstance: config.deviceInstance, bbmd: config.bbmd || undefined }); }
      catch (e) { log(`couldn't rebind to ${config.ip}: ${e.message}`); }
    }
  });
}

module.exports = {
  VERSION, PROP, OBJ, UNITS, Writer, Reader, BacnetClient, createServer, interfaces, broadcastOf,
  frame, npdu, BVLC, ctxUint, ctxObjId, appObjId, appUint, appEnum, appValue, openTag, closeTag,
  decodeApp, decodeUntilClose, decodeObjId, decodeReadPropertyAck, decodeRpmAck, parsePacket, single, readUint, expectCtx,
};

// Packed into an .exe, this file is the entry point but require.main isn't
// set the usual way, so ask the runtime directly.
const isSea = () => { try { return require("node:sea").isSea(); } catch { return false; } };
if (require.main === module || isSea()) main();
