// PenArchive の出力（PDF・SVG・.goodnotes）の JavaScript 版。Swift の Core/Render.swift・GoodNotesWriter.swift と
// PenLibrary.swift の結合 PDF・バインダの PDF を移したもの。engine.js の organize の結果（manifest と StrokeItem）から作る。
// ブラウザ（<script src>、engine.js の後）でも Node（require）でも動く。DOM は使わない。
(function (root) {
"use strict";
const E = typeof module !== "undefined" && module.exports ? require("./engine.js") : root.PenEngine;
const { Rotation, StrokeKey, A4_LANDSCAPE } = E;

const rnd = v => (v < 0 ? -Math.round(-v) : Math.round(v));
const PT_PER_MM = 72 / 25.4;

// ---------- 描画データ（PageDrawing） ----------

const layerColor = layer => (layer === 0 ? [0, 0, 0] : [0.12, 0.31, 0.75]);

/** ページを書き手の向きの紙面（mm）に置いた描画データ。marks: 信号ゾーンに書いた宣言の筆跡 */
function makeDrawing(page, items, fmt = A4_LANDSCAPE, marks = []) {
  const pw = fmt.pageSizeMm[0], ph = fmt.pageSizeMm[1];
  const rot = page.orientation || 0;
  const toPage = (cx, cy) => Rotation.toWriter({ x: cx * fmt.cellMm + fmt.originOffsetMm[0], y: cy * fmt.cellMm + fmt.originOffsetMm[1] }, rot, pw, ph);
  const lineOf = (s, layer) => {
    const pts = new Array(s.count);
    for (let i = 0; i < s.count; i++) pts[i] = toPage(s.xs[i], s.ys[i]);
    return { points: pts, width: 0.25 + 0.35 * Math.min(1, Math.max(0, s.averageForce)), layer };
  };
  const lines = [];
  for (const id of page.strokes) {
    const layer = page.addedFrom != null ? (id >= page.addedFrom ? 1 : 0) : 0;
    const s = items.get(id);
    if (!s || !s.count) continue;
    lines.push(lineOf(s, layer));
  }
  const markLines = [];
  for (const id of marks) { const s = items.get(id); if (s && s.count) markLines.push(lineOf(s, 0)); }
  const [ww, wh] = Rotation.writerSize(rot, pw, ph);
  const z = fmt.signalZone;
  const a = toPage(z[0], z[1]), b = toPage(z[2], z[3]);
  return {
    widthMm: ww, heightMm: wh, lines: markLines.concat(lines),
    zoneRect: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) },
    label: markLines.length ? null : (page.number ?? null),
  };
}

/** そのページを始めた（または戻った）宣言の、紙に書かれた信号ゾーンの筆跡 */
const commandStrokes = (nb, page) => nb.events.filter(e => e.page === page.id && e.source !== "virtual").flatMap(e => e.strokes);

// ---------- PDF（PDFWriter） ----------

/** 小数 2 桁までの数値 */
function f(v) {
  if (!Number.isFinite(v)) return "0";
  const i = rnd(v * 100);
  const a = Math.abs(i), whole = Math.trunc(a / 100), frac = a % 100;
  let s = (i < 0 ? "-" : "") + whole;
  if (frac !== 0) { s += frac < 10 ? ".0" + frac : "." + frac; if (s.endsWith("0")) s = s.slice(0, -1); }
  return s;
}
const escapeASCII = s => [...s].filter(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) < 128).map(c => ("()\\".includes(c) ? "\\" + c : c)).join("");
/** PDF のテキスト文字列（UTF-16BE + BOM の 16 進表記） */
function textString(s) {
  let hex = "FEFF";
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0");
  return `<${hex}>`;
}
const tzParts = new Map();
function zonedParts(d, tz) {
  let fm = tzParts.get(tz);
  if (!fm) { fm = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }); tzParts.set(tz, fm); }
  return Object.fromEntries(fm.formatToParts(d).map(x => [x.type, x.value]));
}
function pdfDate(d, tz) {
  const p = zonedParts(d, tz);
  const local = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const secs = Math.round((local - Math.floor(+d / 1000) * 1000) / 1000);
  const sign = secs >= 0 ? "+" : "-", a = Math.abs(secs);
  return `D:${p.year}${p.month}${p.day}${p.hour}${p.minute}${p.second}${sign}${String(Math.trunc(a / 3600)).padStart(2, "0")}'${String(Math.trunc((a % 3600) / 60)).padStart(2, "0")}'`;
}
const dateStamp = (ms, tz) => { const p = zonedParts(new Date(ms), tz); return `${p.year}-${p.month}-${p.day}`; };

function pageContent(d) {
  const h = d.heightMm;
  let c = "1 J 1 j\n";
  const z = d.zoneRect;
  if (z) {
    c += `0.8 G 0.3 w ${f(z.x * PT_PER_MM)} ${f((h - z.y - z.h) * PT_PER_MM)} ${f(z.w * PT_PER_MM)} ${f(z.h * PT_PER_MM)} re S\n`;
    if (d.label) c += `BT /F1 ${f(9)} Tf 0.55 g ${f((z.x + 1.5) * PT_PER_MM)} ${f((h - z.y - z.h + 1.5) * PT_PER_MM)} Td (${escapeASCII(d.label)}) Tj ET\n`;
  }
  c += "0 G\n";
  const parts = [c];
  const hp = h * PT_PER_MM;
  let current = 0;
  for (const line of d.lines) {
    const first = line.points[0];
    if (!first) continue;
    if (line.layer !== current) { const [r, g, b] = layerColor(line.layer); parts.push(`${f(r)} ${f(g)} ${f(b)} RG\n`); current = line.layer; }
    parts.push(`${f(line.width * PT_PER_MM)} w ${f(first.x * PT_PER_MM)} ${f(hp - first.y * PT_PER_MM)} m\n`);
    if (line.points.length === 1) parts.push(`${f(first.x * PT_PER_MM + 0.01)} ${f(hp - first.y * PT_PER_MM)} l\n`);
    else for (let k = 1; k < line.points.length; k++) { const q = line.points[k]; parts.push(`${f(q.x * PT_PER_MM)} ${f(hp - q.y * PT_PER_MM)} l\n`); }
    parts.push("S\n");
  }
  return parts.join("");
}
const pdfPage = d => ({ widthPt: d.widthMm * PT_PER_MM, heightPt: d.heightMm * PT_PER_MM, content: pageContent(d) });

/** Latin-1 の文字列をバイト列に */
function latin1(s) { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff; return u; }
function concatBytes(chunks) {
  let n = 0; for (const c of chunks) n += c.length;
  const out = new Uint8Array(n); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/**
 * PDF を作る。pages: [{widthPt, heightPt, content}]、meta: {title, keywords, author, created(Date)}、
 * bookmarks: [[題名, ページ番号（0 始まり）]]
 */
function renderPDF(input, meta, tz, bookmarks = [], raw = null) {
  const pages = input.length ? input : [{ widthPt: 297 * PT_PER_MM, heightPt: 210 * PT_PER_MM, content: "" }];
  const n = pages.length;
  const objects = [];
  const kids = pages.map((_, i) => `${5 + i * 2} 0 R`);
  const marks = bookmarks.filter(m => m[1] >= 0 && m[1] < n);
  const outlinesRef = 5 + n * 2;
  objects.push(marks.length ? `<< /Type /Catalog /Pages 2 0 R /Outlines ${outlinesRef} 0 R /PageMode /UseOutlines >>` : "<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Count ${n} /Kids [${kids.join(" ")}] >>`);
  objects.push(`<< /Title ${textString(meta.title)} /Keywords ${textString(meta.keywords || "")} /Author ${textString(meta.author || "")} /Producer (PenArchive) /CreationDate (${pdfDate(meta.created, tz)}) >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((p, i) => {
    const res = p.resources || "/Font << /F1 4 0 R >>";
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(p.widthPt)} ${f(p.heightPt)}] /Resources << ${res} >> /Contents ${6 + i * 2} 0 R >>`);
    const body = p.contentBytes || latin1(p.content);
    objects.push([latin1(`<< /Length ${body.length}${p.filter ? " /Filter " + p.filter : ""} >>\nstream\n`), body, latin1("\nendstream")]);
  });
  if (marks.length) {
    objects.push(`<< /Type /Outlines /First ${outlinesRef + 1} 0 R /Last ${outlinesRef + marks.length} 0 R /Count ${marks.length} >>`);
    marks.forEach((m, k) => {
      const me = outlinesRef + 1 + k;
      let d = `<< /Title ${textString(m[0])} /Parent ${outlinesRef} 0 R /Dest [${5 + m[1] * 2} 0 R /Fit]`;
      if (k > 0) d += ` /Prev ${me - 1} 0 R`;
      if (k < marks.length - 1) d += ` /Next ${me + 1} 0 R`;
      objects.push(d + " >>");
    });
  }
  if (raw) for (const o of raw) objects.push(o);
  const chunks = [latin1("%PDF-1.4\n%âãÏÓ\n")];
  let len = chunks[0].length;
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(len);
    const parts = [latin1(`${i + 1} 0 obj\n`), ...(Array.isArray(o) ? o : [latin1(o)]), latin1("\nendobj\n")];
    for (const p of parts) { chunks.push(p); len += p.length; }
  });
  let x = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) x += String(o).padStart(10, "0") + " 00000 n \n";
  x += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(latin1(x));
  return concatBytes(chunks);
}

// ---------- SVG（SVGWriter） ----------

const escXML = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function renderSVG(d, title) {
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${f(d.widthMm)}mm" height="${f(d.heightMm)}mm" viewBox="0 0 ${f(d.widthMm)} ${f(d.heightMm)}">\n<title>${escXML(title)}</title>\n<rect width="100%" height="100%" fill="#fff"/>\n`;
  const z = d.zoneRect;
  if (z) {
    s += `<rect x="${f(z.x)}" y="${f(z.y)}" width="${f(z.w)}" height="${f(z.h)}" fill="none" stroke="#ccc" stroke-width="0.1"/>\n`;
    if (d.label != null) s += `<text x="${f(z.x + 1.5)}" y="${f(z.y + z.h - 1.5)}" font-family="Helvetica, Arial, sans-serif" font-size="3.2" fill="#888">${escXML(d.label)}</text>\n`;
  }
  s += `<g fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round">\n`;
  const parts = [s];
  for (const line of d.lines) {
    const first = line.points[0];
    if (!first) continue;
    parts.push(`<path d="M${f(first.x)} ${f(first.y)}`);
    if (line.points.length === 1) parts.push("h0.01");
    else for (let k = 1; k < line.points.length; k++) parts.push(`L${f(line.points[k].x)} ${f(line.points[k].y)}`);
    parts.push(`" stroke-width="${f(line.width)}"`);
    if (line.layer !== 0) parts.push(` stroke="rgb(${layerColor(line.layer).map(c => rnd(c * 255)).join(",")})"`);
    parts.push("/>\n");
  }
  parts.push("</g>\n</svg>\n");
  return parts.join("");
}

// ---------- ノート・バインダの PDF（PenLibrary.swift） ----------

function keywords(nb, pages, tz) {
  const k = [nb.title];
  for (const s of pages) {
    if (s.paper) k.push(`p${s.paper.section}-${s.paper.owner}-${s.paper.book}-${s.paper.page}`);
    if (s.number != null) k.push(`page-${s.number}`);
  }
  k.push(...[...new Set(pages.map(s => dateStamp(StrokeKey.ms(s.created) ?? 0, tz)))].sort());
  return [...new Set(k)].join(", ");
}
const created = key => new Date(StrokeKey.ms(key ?? "") ?? 0);
const drawingOf = (nb, page, items, fmt) => makeDrawing(page, items, fmt, commandStrokes(nb, page));

/** 1 ページの PDF（pages/<file>.pdf と同じ） */
function pagePDF(nb, page, items, tz, fmt = A4_LANDSCAPE) {
  const stem = page.file ?? page.id;
  return renderPDF([pdfPage(drawingOf(nb, page, items, fmt))], { title: `${nb.title} ${stem}`, keywords: keywords(nb, [page], tz), created: created(page.created) }, tz);
}
function pageSVGFile(nb, page, items, fmt = A4_LANDSCAPE) { return renderSVG(drawingOf(nb, page, items, fmt), page.file ?? page.id); }

/** ノートの結合 PDF（<ノート名>.pdf）。pages を省けば外していない全ページ */
function notePDF(nb, items, tz, pages = null, fmt = A4_LANDSCAPE) {
  const live = pages || nb.pages.filter(p => p.excluded !== true && p.strokes.length);
  return renderPDF(live.map(p => pdfPage(drawingOf(nb, p, items, fmt))), { title: nb.title, keywords: keywords(nb, live, tz), created: created(nb.opened) }, tz);
}

/** 通常のバインダの PDF（ノートの順、ノートごとのしおりつき）。only: 送るページの ID の集合（差分） */
function binderPDF(notes, items, tz, only = null, fmt = A4_LANDSCAPE) {
  const pages = [], marks = [];
  for (const nb of [...notes].sort((a, b) => (a.opened < b.opened ? -1 : a.opened > b.opened ? 1 : 0))) {
    if (nb.excluded === true) continue;
    const live = nb.pages.filter(p => p.excluded !== true && p.strokes.length && (!only || only.has(p.id)));
    if (!live.length) continue;
    marks.push([`${nb.title}（${dateStamp(StrokeKey.ms(nb.opened) ?? 0, tz)}）`, pages.length]);
    for (const p of live) pages.push(pdfPage(drawingOf(nb, p, items, fmt)));
  }
  const first = notes[0];
  return renderPDF(pages, { title: first?.binderTitle ?? "バインダ", keywords: notes.map(n => n.title).join(", "), created: created(first?.opened) }, tz, marks);
}

// ---------- GoodNotes（GoodNotesWriter.swift） ----------

class Proto {
  constructor() { this.parts = []; this.length = 0; }
  push(u) { this.parts.push(u); this.length += u.length; }
  static varintBytes(v) {
    let n = BigInt.asUintN(64, BigInt(v));
    const out = [];
    do { let b = Number(n & 0x7fn); n >>= 7n; if (n !== 0n) b |= 0x80; out.push(b); } while (n !== 0n);
    return Uint8Array.from(out);
  }
  tag(field, wire) { this.push(Proto.varintBytes(field * 8 + wire)); }
  varint(field, v) { this.tag(field, 0); this.push(Proto.varintBytes(v)); return this; }
  double(field, v) { this.tag(field, 1); const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); this.push(b); return this; }
  float(field, v) { this.tag(field, 5); const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); this.push(b); return this; }
  bytes(field, u) { this.tag(field, 2); this.push(Proto.varintBytes(u.length)); this.push(u); return this; }
  string(field, s) { return this.bytes(field, new TextEncoder().encode(s)); }
  msg(field, m) { return this.bytes(field, m.data); }
  get data() { return concatBytes(this.parts); }
}
const P = build => { const m = new Proto(); build(m); return m; };

const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(d) { let c = 0xffffffff; for (let i = 0; i < d.length; i++) c = crcTable[(c ^ d[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

/** 無圧縮の zip */
class ZipWriter {
  constructor() { this.out = []; this.outLen = 0; this.central = []; this.count = 0; }
  static le(v, n) { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (v >>> (8 * i)) & 0xff; return b; }
  add(name, data) {
    const nm = new TextEncoder().encode(name), crc = crc32(data), size = data.length, offset = this.outLen;
    const time = 0, date = (0 << 9) | (1 << 5) | 1;
    const L = ZipWriter.le;
    const h = concatBytes([L(0x04034b50, 4), L(20, 2), L(0x0800, 2), L(0, 2), L(time, 2), L(date, 2), L(crc, 4), L(size, 4), L(size, 4), L(nm.length, 2), L(0, 2), nm, data]);
    this.out.push(h); this.outLen += h.length;
    this.central.push(concatBytes([L(0x02014b50, 4), L(20, 2), L(20, 2), L(0x0800, 2), L(0, 2), L(time, 2), L(date, 2), L(crc, 4), L(size, 4), L(size, 4),
      L(nm.length, 2), L(0, 2), L(0, 2), L(0, 2), L(0, 2), L(0, 4), L(offset, 4), nm]));
    this.count += 1;
  }
  finish() {
    const central = concatBytes(this.central), L = ZipWriter.le;
    return concatBytes([...this.out, central, L(0x06054b50, 4), L(0, 2), L(0, 2), L(this.count, 2), L(this.count, 2), L(central.length, 4), L(this.outLen, 4), L(0, 2)]);
  }
}

const UNITS_PER_PT = 11 / 6;
const SCHEMA_VERSION = 24;
const STROKE_SCHEMA = "vuA(v)A(S(uu))A(S(uuuu))vA(f)";
const KEY_ALPHABET = [..."!-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz~"];

function keyAfter(a) {
  if (!a) return "40";
  const digits = [...a].map(c => Math.max(0, KEY_ALPHABET.indexOf(c)));
  for (let i = digits.length - 1; i >= 0; i--) {
    if (digits[i] < KEY_ALPHABET.length - 1)
      return digits.slice(0, i).map(d => KEY_ALPHABET[d]).join("") + KEY_ALPHABET[digits[i] + 1] + KEY_ALPHABET[1].repeat(digits.length - i - 1);
  }
  return a + KEY_ALPHABET[Math.trunc(KEY_ALPHABET.length / 2)];
}
function uuidPlusOne(s) {
  const hex = s.replace(/-/g, "");
  if (!/^[0-9A-Fa-f]{32}$/.test(hex)) return s;
  const v = (BigInt("0x" + hex) + 1n) & ((1n << 128n) - 1n);
  const h = v.toString(16).toUpperCase().padStart(32, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function pathTemplate(pts0, thickness) {
  const p = pts0.length === 1 ? [pts0[0], { x: pts0[0].x + 0.1, y: pts0[0].y }] : pts0;
  const n = p.length;
  const v = new DataView(new ArrayBuffer(2 + 4 + 4 + 2 + (n - 1) * 2 + 4 + 8 + 4 + (n - 1) * 16 + 2 + 4));
  let o = 0;
  const u16 = x => { v.setUint16(o, x, true); o += 2; }, u32 = x => { v.setUint32(o, x, true); o += 4; }, fl = x => { v.setFloat32(o, x, true); o += 4; };
  u16(2); fl(thickness); u32(n); u16(0);
  for (let i = 1; i < n; i++) u16(1);
  u32(1); fl(p[0].x); fl(p[0].y);
  u32(n - 1);
  for (let i = 1; i < n; i++) { fl((p[i - 1].x + p[i].x) / 2); fl((p[i - 1].y + p[i].y) / 2); fl(p[i].x); fl(p[i].y); }
  u16(1); u32(0);
  const body = new Uint8Array(v.buffer);
  const schema = concatBytes([new TextEncoder().encode(STROKE_SCHEMA), Uint8Array.of(0)]);
  return concatBytes([new TextEncoder().encode("tpl"), Uint8Array.of(0), ZipWriter.le(8 + schema.length + body.length, 4), schema, body]);
}
/** bv41 の入れ物（LZ4 ブロックは圧縮せず、全体を 1 つのリテラルとして置く） */
function blob(body) {
  const out = [];
  const block = 32768;
  let i = 0;
  do {
    const chunk = body.subarray(i, Math.min(body.length, i + block));
    const n = chunk.length;
    const head = [];
    if (n < 15) head.push(n << 4);
    else { head.push(0xf0); let rest = n - 15; while (rest >= 255) { head.push(0xff); rest -= 255; } head.push(rest); }
    const payload = concatBytes([Uint8Array.from(head), chunk]);
    out.push(new TextEncoder().encode("bv41"), ZipWriter.le(n, 4), ZipWriter.le(payload.length, 4), payload);
    i += block;
  } while (i < body.length);
  out.push(new TextEncoder().encode("bv4$"));
  return concatBytes(out);
}

function randomUUID() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID().toUpperCase();
  const b = new Uint8Array(16);
  for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const rand32 = () => Math.floor(Math.random() * 0x100000000);
const rand63 = () => (BigInt(rand32()) << 31n) ^ BigInt(rand32()) | 1n;

/** .goodnotes を作る。pages: [{widthPt, heightPt, strokes: [{points(pt), width(pt), color[r,g,b]}]}]、background: PDF のバイト列 */
function goodnotesWrite(title, background, input, now = new Date()) {
  const nowMs = rnd(+now), nowInt = nowMs;
  const device = rand63();
  const events = [], notesIndex = [], files = [];
  let sequence = 0;
  const stamp = () => P(m => { m.varint(1, 1); m.varint(2, rand32()); });
  const lwwS = s => P(m => { m.string(1, s); m.msg(2, stamp()); });
  const lwwU = v => P(m => { if (v !== 0) m.varint(1, v); m.msg(2, stamp()); });
  const point = (x, y) => P(m => { if (x !== 0) m.float(1, x); if (y !== 0) m.float(2, y); });
  const color = (r, g, b) => P(m => [r, g, b, 1].forEach((c, i) => { if (c !== 0) m.float(i + 1, c); }));
  const delimited = m => { const d = m.data; return concatBytes([Proto.varintBytes(d.length), d]); };
  const event = (kind, target, body, extra) => {
    body.double(10, nowMs); body.string(11, randomUUID()); body.varint(13, device);
    body.varint(14, nowInt + Math.floor(Math.random() * 256)); body.varint(15, SCHEMA_VERSION);
    if (extra) extra(body);
    events.push(P(m => { m.string(1, target); m.msg(kind, body); }));
  };
  const notesEvents = (nid, did, version) => {
    const store = P(m => { m.varint(1, 1); m.string(2, did); m.string(4, nid); if (version !== 0n) m.varint(5, version); m.string(6, "auto"); });
    event(105, nid, store);
    const ni = P(m => {
      m.string(1, did); m.string(2, nid); m.double(10, nowMs); m.string(11, randomUUID());
      if (version !== 0n) m.varint(12, version);
      m.string(13, "auto"); m.varint(14, 1); m.string(15, randomUUID()); m.varint(17, device); m.varint(18, nowInt); m.varint(19, SCHEMA_VERSION);
    });
    events.push(P(m => { m.string(1, nid); m.msg(104, ni); }));
    event(102, nid, P(m => m.string(1, nid)), b => b.string(16, did));
  };
  const strokeRec = s => {
    const sid = randomUUID(), st = stamp();
    sequence += 1;
    const meta = P(m => { m.string(1, sid); m.msg(2, st); m.varint(8, device); m.varint(9, sequence); m.varint(14, 5381); m.varint(16, SCHEMA_VERSION); });
    const u = UNITS_PER_PT;
    const b = P(m => {
      m.string(1, sid);
      m.bytes(2, blob(pathTemplate(s.points.map(q => ({ x: q.x * u, y: q.y * u })), s.width * u)));
      m.msg(4, color(...s.color));
      m.bytes(6, new Uint8Array(0));
      m.msg(7, P(x => x.msg(1, stamp())));
      m.bytes(9, new Uint8Array(0));
      m.msg(15, st);
      m.bytes(20, new Uint8Array(0));
      m.varint(21, SCHEMA_VERSION);
    });
    return [meta, P(m => m.msg(7, b))];
  };

  const pages = input.length ? input : [{ widthPt: 595.28, heightPt: 841.89, strokes: [] }];
  const did = randomUUID(), aid = randomUUID(), folder = randomUUID();
  const first = pages[0];
  const createdMsg = P(m => {
    m.string(1, did); m.msg(2, lwwS(title)); m.msg(3, lwwS(folder)); m.msg(6, lwwS(first.widthPt <= first.heightPt ? "P" : "L"));
    m.msg(7, lwwS(folder)); m.string(9, "auto"); m.double(10, nowMs); m.string(11, randomUUID()); m.varint(13, device); m.varint(14, nowInt);
    m.bytes(17, new Uint8Array(0)); m.bytes(18, new Uint8Array(0)); m.msg(19, P(x => x.msg(2, stamp()))); m.varint(20, SCHEMA_VERSION);
  });
  events.push(P(m => { m.string(1, did); m.msg(30, createdMsg); }));
  const att = P(m => {
    m.string(1, aid); m.string(2, aid); m.varint(5, background.length); m.string(6, did); m.double(10, nowMs); m.string(11, randomUUID());
    m.msg(12, P(x => { x.varint(1, 1); x.varint(2, pages.length); })); m.varint(14, device); m.varint(15, nowInt); m.varint(16, SCHEMA_VERSION);
  });
  events.push(P(m => { m.string(1, aid); m.msg(6, att); }));
  event(105, aid, P(m => { m.string(2, did); m.string(3, aid); }));
  files.push(["attachments/" + aid, background]);
  const attIndex = P(m => { m.string(1, aid); m.string(2, "attachments/" + aid); });

  let key = null, firstPage = "";
  const inked = [];
  pages.forEach((p, k) => {
    const u = UNITS_PER_PT;
    const size = [p.widthPt * u, p.heightPt * u];
    const tid = randomUUID();
    const mx = 44 * size[0] / (455.04 * u), my = 58.6667 * size[1] / (588.45 * u);
    const layer = P(m => {
      m.string(1, did); m.string(2, tid); m.string(4, aid); m.varint(5, k + 1); m.varint(6, 1); m.double(7, 29.33333396911621);
      m.msg(8, point(size[0], size[1])); m.double(10, nowMs); m.string(11, randomUUID());
      m.msg(12, P(x => { x.double(1, 29.33333396911621); x.msg(2, stamp()); }));
      m.msg(13, lwwU(1)); m.varint(15, device); m.varint(16, nowInt); m.msg(17, lwwU(1));
      m.msg(18, P(a => {
        a.msg(1, P(x => { x.msg(1, point(mx, my)); x.msg(2, point(size[0] - 2 * mx, size[1] - 2 * my)); }));
        a.float(2, 28.416668); a.float(3, 0.9166667); a.varint(5, 1);
      }));
      m.msg(19, P(x => x.msg(2, stamp()))); m.varint(21, SCHEMA_VERSION);
    });
    events.push(P(m => { m.string(1, tid); m.msg(2, layer); }));
    const pid = randomUUID();
    if (k === 0) firstPage = pid;
    key = keyAfter(key);
    const pe = P(m => {
      m.string(1, did); m.string(2, pid); m.msg(3, lwwS(tid)); m.msg(4, lwwS(key)); m.double(10, nowMs); m.string(11, randomUUID());
      m.bytes(12, new Uint8Array(0)); m.varint(13, device); m.varint(14, nowInt); m.varint(15, SCHEMA_VERSION);
      const canvas = P(c => c.msg(2, P(x => { x.msg(1, color(0.8667, 0.8667, 0.8667)); x.msg(2, color(1, 1, 1)); })));
      m.msg(17, P(x => { x.msg(1, canvas); x.msg(2, stamp()); }));
    });
    events.push(P(m => { m.string(1, pid); m.msg(54, pe); }));
    const nid = uuidPlusOne(pid);
    notesIndex.push(P(m => { m.string(1, nid); m.string(2, "notes/" + nid); }));
    notesEvents(nid, did, 0n);
    const recs = [];
    for (const s of p.strokes) { if (!s.points.length) continue; const [meta, payload] = strokeRec(s); recs.push(delimited(meta), delimited(payload)); }
    const records = concatBytes(recs);
    files.push(["notes/" + nid, records]);
    if (records.length) inked.push(nid);
  });
  const cur = P(m => {
    m.string(1, did); m.string(2, firstPage); m.string(3, "PagingViewServiceUpdater:" + randomUUID()); m.double(10, nowMs); m.string(11, randomUUID());
    m.bytes(12, new Uint8Array(0)); m.varint(13, device); m.varint(14, nowInt); m.varint(15, SCHEMA_VERSION);
  });
  events.push(P(m => { m.string(1, did); m.msg(10, cur); }));
  for (const nid of inked) notesEvents(nid, did, rand63());

  const zip = new ZipWriter();
  zip.add("schema.pb", P(m => m.varint(1, SCHEMA_VERSION)).data);
  zip.add("document.info.pb", new Uint8Array(0));
  zip.add("index.notes.pb", concatBytes(notesIndex.map(delimited)));
  zip.add("index.attachments.pb", delimited(attIndex));
  zip.add("index.events.pb", concatBytes(events.map(delimited)));
  for (const [name, data] of files) zip.add(name, data);
  return zip.finish();
}

/** ノートのページの .goodnotes: 線は GoodNotes のペンの線（層の色）、枠と番号は背景の PDF。groups: [{note, pages}] */
function goodnotesOf(groups, title, items, tz, fmt = A4_LANDSCAPE, now = new Date()) {
  const drawings = groups.flatMap(g => g.pages.map(p => drawingOf(g.note, p, items, fmt)));
  const k = PT_PER_MM;
  const background = renderPDF(drawings.map(d => pdfPage({ ...d, lines: [] })), { title, keywords: "", created: now }, tz);
  const pages = drawings.map(d => ({
    widthPt: d.widthMm * k, heightPt: d.heightMm * k,
    strokes: d.lines.map(l => ({ points: l.points.map(q => ({ x: q.x * k, y: q.y * k })), width: l.width * k, color: layerColor(l.layer) })),
  }));
  return goodnotesWrite(title, background, pages, now);
}

/** 送るファイル（engine.js の sendingSet の結果から）。format: "pdf" | "goodnotes"。{ name, bytes, mime } */
function sendingFile(set, items, tz, format = "pdf", fmt = A4_LANDSCAPE) {
  if (format === "goodnotes") return { name: set.stem + ".goodnotes", bytes: goodnotesOf(set.groups, set.title, items, tz, fmt), mime: "application/octet-stream" };
  if (set.binder) {
    const only = new Set(set.groups.flatMap(g => g.pages.map(p => p.id)));
    return { name: set.stem + ".pdf", bytes: binderPDF(set.groups.map(g => g.note), items, tz, only, fmt), mime: "application/pdf" };
  }
  const g = set.groups[0];
  return { name: set.stem + ".pdf", bytes: notePDF(g.note, items, tz, g.pages, fmt), mime: "application/pdf" };
}

const api = { makeDrawing, renderPDF, renderSVG, pdfPage, pageContent, pagePDF, pageSVGFile, notePDF, binderPDF, goodnotesOf, goodnotesWrite, sendingFile, commandStrokes, latin1, concatBytes, crc32, ZipWriter, Proto, PT_PER_MM, f, pdfDate, textString };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenRender = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
