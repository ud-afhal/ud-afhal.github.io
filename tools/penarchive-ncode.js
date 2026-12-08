// Ncode パターンの生成と、パターン入りの印刷用 PDF（Core/Ncode.swift の JavaScript 版）。
// 作業用紙（WorkSheet）・論文の印刷用 PDF のパターン・書き込みの座標の変換に使う。
// ブラウザ（<script src>）でも Node（require）でも動く。CI で Swift の出力とバイト単位で比べる（tools/ncode_compare.js）。
(function (root) {
"use strict";

// ---------- ワード（72 bit。bit j を配列の j 番目に持つ） ----------

function wordFromHex(hex) {
  const bits = new Uint8Array(72);
  const hi = parseInt(hex.slice(0, 2), 16);
  const lo = BigInt("0x" + hex.slice(2));
  for (let j = 0; j < 64; j++) bits[j] = Number((lo >> BigInt(j)) & 1n);
  for (let j = 64; j < 72; j++) bits[j] = (hi >> (j - 64)) & 1;
  return bits;
}
const xorWord = (a, b) => a.map((x, i) => x ^ b[i]);

const PLAIN_CONST = wordFromHex("d77b28988a4c0b6bef");
const BASIS = ["0301000c9008000800", "000000083008040000", "0000000ca004080000", "00000004e005000000",
  "0000000c300a000000", "00000008b400000000", "000000082800000000"].map(wordFromHex);

/** 基底の部分集合（bit i が Bi）から作る書籍 */
function variant(subset, name = "", cellsX = 0, cellsY = 0) {
  let c = PLAIN_CONST;
  for (let i = 0; i < 7; i++) if ((subset >> i) & 1) c = xorWord(c, BASIS[i]);
  return { name, const: c, cellsX, cellsY, subset };
}
const OFFICIAL_SUBSETS = { 0: "plain", 72: "grid", 100: "a5-plain", 124: "a5-lined", 10: "manuscript", 50: "check-list",
  2: "meeting-minutes", 34: "log-sheet", 88: "landscape", 15: "storyboard-a4", 23: "storyboard-letter",
  80: "dot", 40: "letter", 64: "lined", 42: "cornell" };
const PEN_BOOK_PLAIN = 551, PEN_BOOK_DELTA = [1730, 19, 50, 1, 2, 7, 15];
function penBook(subset) { let b = PEN_BOOK_PLAIN; for (let i = 0; i < 7; i++) if ((subset >> i) & 1) b ^= PEN_BOOK_DELTA[i]; return b; }
const STORYBOARD_A4 = variant(0b0001111, "storyboard-a4", 125, 88);

// ---------- 符号化（NcodeEncoder） ----------

const MASKS = [
  0x004103, 0x000081, 0x00000c, 0x000008, 0x004103, 0x000081, 0x00000c, 0x000008,
  0x004103, 0x000081, 0x004103, 0x000081, 0x004103, 0x000081, 0x004103, 0x000081,
  0x000180, 0x000100, 0x004103, 0x000081, 0x184103, 0x100081, 0x000003, 0x000002,
  0x152765, 0x0605b9, 0x12b35e, 0x031d94, 0x004103, 0x000081, 0x002000, 0x000000,
  0x064103, 0x040081, 0x004103, 0x000081, 0x0cb753, 0x0a8cfa, 0x149c97, 0x189765,
  0x000003, 0x000002, 0x004103, 0x000081, 0x01c103, 0x010081, 0x001800, 0x001000,
  0x000600, 0x000400, 0x004103, 0x000081, 0x000040, 0x000000, 0x000600, 0x000400,
  0x004103, 0x000081, 0x004103, 0x000081, 0x004103, 0x000081, 0x004103, 0x000081,
  0x004103, 0x000081, 0x004103, 0x000081, 0x000030, 0x000020, 0x000180, 0x000100,
];
const MAX_PAGE = 63, MAX_CELL = 127;
const parity = v => { v ^= v >>> 16; v ^= v >>> 8; v ^= v >>> 4; v ^= v >>> 2; v ^= v >>> 1; return v & 1; };
const features = (cx, cy, page) => (cx & 0x7f) | ((cy & 0x7f) << 7) | ((cx & cy & 1) << 14) | ((page & 0x3f) << 15);

function word(cx, cy, page, book) {
  if (!(cx >= 0 && cx <= MAX_CELL && cy >= 0 && cy <= MAX_CELL)) throw new Error("セル座標は 0–127 のみ生成できる");
  if (!(page >= 1 && page <= MAX_PAGE)) throw new Error("ページは 1–63 のみ生成できる");
  const f = features(cx, cy, page);
  const out = new Uint8Array(72);
  for (let j = 0; j < 72; j++) out[j] = parity(MASKS[j] & f) ^ book.const[j];
  return out;
}

// ---------- ラスタ（1 bit、1 = 黒、行は MSB 先頭） ----------

const SHAPE0 = [[0, 0], [1, 0], [1, 1], [2, 1], [2, 2], [3, 2]];
const SHAPE1 = [[2, 0], [3, 0], [1, 1], [2, 1], [0, 2], [1, 2]];
const STYLES = {
  full: s0 => (s0 ? SHAPE0 : SHAPE1),
  center4: s0 => (s0 ? [[1, 0], [1, 1], [2, 1], [2, 2]] : [[2, 0], [1, 1], [2, 1], [1, 2]]),
  dot2: () => [[1, 1], [2, 1]],
};

class Raster {
  constructor(width, height) {
    this.width = width; this.height = height; this.rowBytes = (width + 7) >> 3;
    this.bytes = new Uint8Array(this.rowBytes * height);
  }
  set(x, y) { if (x >= 0 && y >= 0 && x < this.width && y < this.height) this.bytes[y * this.rowBytes + (x >> 3)] |= 0x80 >> (x & 7); }
  /** 1 ページ分のパターン。ラスタの端まで（端で欠けるセルも）描く */
  drawPattern(book, page, ox, oy, style = "full") {
    const shape = STYLES[style];
    const nx = Math.min(MAX_CELL + 1, Math.trunc((this.width - ox + 55) / 56));
    const ny = Math.min(MAX_CELL + 1, Math.trunc((this.height - oy + 55) / 56));
    for (let cy = 0; cy < ny; cy++) for (let cx = 0; cx < nx; cx++) {
      const w = word(cx, cy, page, book);
      for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
        let dx = 0, dy = 0;
        if (r !== 0 && c !== 0) { const i = (r - 1) * 6 + (c - 1); dx = w[2 * i] ? 1 : -1; dy = w[2 * i + 1] ? 1 : -1; }
        const kx = cx * 7 + c, ky = cy * 7 + r;
        const s0 = r === 0 || c === 0 ? ((kx + ky) & 1) === 0 : dx === dy;
        const bx = ox + 8 * kx + dx - 1, by = oy + 8 * ky + dy - 1;
        for (const [px, py] of shape(s0)) this.set(bx + px, by + py);
      }
    }
    return this;
  }
}

// ---------- 配置（NcodePrintablePDF.geometry・pointFor） ----------

const DPI = 600, PT_PER_PX = 72 / DPI;
const geometry = (w, h) => ({ w: Math.trunc(w / PT_PER_PX), h: Math.trunc(h / PT_PER_PX), ox: 0, oy: 0 });
/** セル座標 → 用紙の pt（左下原点） */
function pointFor(cellX, cellY, w, h) {
  const g = geometry(w, h);
  const px = g.ox + cellX * 56, py = g.oy + cellY * 56;
  return { x: px * w / g.w, y: h - py * h / g.h };
}
function rasterFor(subset, codePage, w, h, style) {
  const g = geometry(w, h);
  return new Raster(g.w, g.h).drawPattern(variant(subset), codePage, g.ox, g.oy, style);
}

/** Swift の (v * 1000).rounded() / 1000 を整数か Double の表記で */
function fmt(v) {
  const r = (v < 0 ? -Math.round(-v * 1000) : Math.round(v * 1000)) / 1000;
  return Number.isInteger(r) ? String(r) : String(r);
}

// ---------- zlib ----------

function adler32(d) {
  let a = 1, b = 0, i = 0;
  while (i < d.length) {
    const end = Math.min(d.length, i + 5552);
    while (i < end) { a += d[i]; b += a; i++; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const concat = parts => { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
/** 無圧縮の zlib（Swift の Linux 版と同じ。比べるときに使う） */
function zlibStored(input) {
  const parts = [Uint8Array.of(0x78, 0x9c)];
  let i = 0;
  do {
    const n = Math.min(65535, input.length - i);
    parts.push(Uint8Array.of(i + n >= input.length ? 1 : 0, n & 0xff, n >> 8, ~n & 0xff, (~n >> 8) & 0xff), input.subarray(i, i + n));
    i += n;
  } while (i < input.length);
  const a = adler32(input);
  parts.push(Uint8Array.of(a >>> 24, (a >>> 16) & 0xff, (a >>> 8) & 0xff, a & 0xff));
  return concat(parts);
}
/** 圧縮した zlib（ブラウザの CompressionStream。使えなければ無圧縮） */
async function zlibDeflate(input) {
  if (typeof CompressionStream === "undefined") return zlibStored(input);
  const cs = new CompressionStream("deflate");
  const out = new Response(new Blob([input]).stream().pipeThrough(cs)).arrayBuffer();
  return new Uint8Array(await out);
}

// ---------- パターン入りの印刷用 PDF（NcodePrintablePDF.make） ----------

const utf8 = s => new TextEncoder().encode(s);

/**
 * pages: [{ subset, codePage, w, h（pt）, design（PDF の描画命令）, layers: [{style, ink, clip}], upsideDown }]
 * compress: (Uint8Array) => Uint8Array | Promise<Uint8Array>（既定は無圧縮）
 */
async function makePrintable(pages, compress = zlibStored) {
  const objects = [];
  const add = d => { objects.push(d); return objects.length; };
  const catalogId = add(null), pagesId = add(null);
  const kids = [];
  for (const p of pages) {
    const g = geometry(p.w, p.h);
    const xobjects = [], draws = [], rasters = new Map();
    for (const layer of p.layers || [{ style: "full", ink: 1 }]) {
      let imgId = rasters.get(layer.style);
      if (!imgId) {
        const r = new Raster(g.w, g.h).drawPattern(variant(p.subset), p.codePage, g.ox, g.oy, layer.style);
        const packed = await compress(r.bytes);
        imgId = add(concat([utf8(`<< /Type /XObject /Subtype /Image /Width ${g.w} /Height ${g.h} /ImageMask true /BitsPerComponent 1 /Decode [1 0] /Interpolate false /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`), packed, utf8("\nendstream")]));
        rasters.set(layer.style, imgId);
        xobjects.push(`/P${imgId} ${imgId} 0 R`);
      }
      const clip = layer.clip ? `${fmt(layer.clip.x)} ${fmt(layer.clip.y)} ${fmt(layer.clip.w)} ${fmt(layer.clip.h)} re W n ` : "";
      draws.push(`q ${clip}0 0 0 ${fmt(layer.ink ?? 1)} k ${fmt(p.w)} 0 0 ${fmt(p.h)} 0 0 cm /P${imgId} Do Q`);
    }
    const body = `q\n${p.design || ""}\nQ\n${draws.join("\n")}`;
    const content = (p.upsideDown ? `q -1 0 0 -1 ${fmt(p.w)} ${fmt(p.h)} cm\n${body}\nQ` : body) + "\n";
    const cdata = utf8(content);
    const csId = add(concat([utf8(`<< /Length ${cdata.length} >>\nstream\n`), cdata, utf8("endstream")]));
    kids.push(add(utf8(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${fmt(p.w)} ${fmt(p.h)}] /Resources << /XObject << ${xobjects.join(" ")} >> /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> /F2 << /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >> /F3 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> >> /ExtGState << /W50 << /Type /ExtGState /ca 0.5 >> >> >> /Contents ${csId} 0 R >>`)));
  }
  objects[catalogId - 1] = utf8(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  objects[pagesId - 1] = utf8(`<< /Type /Pages /Kids [${kids.map(k => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`);
  const parts = [utf8("%PDF-1.4\n%âãÏÓ\n")];
  let len = parts[0].length;
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(len);
    for (const d of [utf8(`${i + 1} 0 obj\n`), o, utf8("\nendobj\n")]) { parts.push(d); len += d.length; }
  });
  let x = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) x += String(o).padStart(10, "0") + " 00000 n \n";
  x += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  parts.push(utf8(x));
  return concat(parts);
}

// ---------- 作業用紙（WorkSheet） ----------

const A4_LANDSCAPE = { w: 841, h: 595 };
const SIGNAL_ZONE = [107, 2, 123, 12];
function zoneRect(z) {
  const p0 = pointFor(z[0], z[1], A4_LANDSCAPE.w, A4_LANDSCAPE.h), p1 = pointFor(z[2], z[3], A4_LANDSCAPE.w, A4_LANDSCAPE.h);
  return { x: p0.x, y: p1.y, w: p1.x - p0.x, h: p0.y - p1.y };
}
/** 線の種類: { kind: "cyan", width } | { kind: "gray", width, gray } | { kind: "dashed", ... on, off } | { kind: "corners", width, gray, arm } */
function drawRect(r, line) {
  const f = fmt, box = `${f(r.x)} ${f(r.y)} ${f(r.w)} ${f(r.h)} re S`;
  switch (line.kind) {
    case "cyan": return `0.75 0 0 0 K ${f(line.width)} w ${box}`;
    case "gray": return `${f(line.gray)} G ${f(line.width)} w ${box}`;
    case "dashed": return `${f(line.gray)} G ${f(line.width)} w [${f(line.on)} ${f(line.off)}] 0 d ${box} [] 0 d`;
    default: {
      const a = line.arm, x0 = r.x, y0 = r.y, x1 = r.x + r.w, y1 = r.y + r.h;
      const paths = [
        `${f(x0)} ${f(y0 + a)} m ${f(x0)} ${f(y0)} l ${f(x0 + a)} ${f(y0)} l`,
        `${f(x1 - a)} ${f(y0)} m ${f(x1)} ${f(y0)} l ${f(x1)} ${f(y0 + a)} l`,
        `${f(x1)} ${f(y1 - a)} m ${f(x1)} ${f(y1)} l ${f(x1 - a)} ${f(y1)} l`,
        `${f(x0 + a)} ${f(y1)} m ${f(x0)} ${f(y1)} l ${f(x0)} ${f(y1 - a)} l`,
      ];
      return `${f(line.gray)} G ${f(line.width)} w 0 J 0 j ` + paths.map(p => p + " S").join(" ");
    }
  }
}
const MONO_LINE = { kind: "corners", width: 0.5, gray: 0.4, arm: 8 };
/** 作業用紙（A4 横、storyboard-a4 のコード）。既定は両面（表 1 ページ目・裏 2 ページ目）、四隅の枠、極小マーク */
function worksheetPDF(codePages = [1, 2], line = MONO_LINE, marks = "dot2", compress = zlibStored) {
  return makePrintable(codePages.map(cp => ({ subset: 15, codePage: cp, w: A4_LANDSCAPE.w, h: A4_LANDSCAPE.h,
    design: drawRect(zoneRect(SIGNAL_ZONE), line), layers: [{ style: marks, ink: 1 }], upsideDown: cp === 2 })), compress);
}

// ---------- 論文（Documents.swift の割り当てと配置） ----------

const USABLE_SUBSETS = [];
for (let s = 0; s < 128; s++) if (!(s in OFFICIAL_SUBSETS)) USABLE_SUBSETS.push(s);
const DOC_PEN_BOOKS = new Set(USABLE_SUBSETS.map(penBook));
const CAPACITY = USABLE_SUBSETS.length * MAX_PAGE;

/** count ページ分のコード。割り当ては追記だけで使い回さない。used: "subset/page" の集合 */
function allocate(count, used) {
  if (count <= 0) return [];
  const out = [];
  for (const s of USABLE_SUBSETS) {
    let last = 0;
    for (const k of used) { const [a, b] = k.split("/").map(Number); if (a === s && b > last) last = b; }
    for (let p = last + 1; p <= MAX_PAGE && out.length < count; p++) out.push({ subset: s, page: p });
    if (out.length === count) return out;
  }
  return null;
}
const A4 = { w: 595, h: 841 };
/** 回転後の原ページの大きさに対する用紙・倍率・置き位置 */
function place(w, h, docScale) {
  const landscape = w > h;
  const pw = landscape ? A4.h : A4.w, ph = landscape ? A4.w : A4.h;
  if (!(w > 0 && h > 0)) return { paper: [pw, ph], scale: 1, offset: [0, 0] };
  const s = Math.min(pw / w, ph / h) * Math.max(0.1, Math.min(1, docScale));
  return { paper: [pw, ph], scale: s, offset: [(pw - w * s) / 2, (ph - h * s) / 2] };
}
const usedSlots = file => new Set((file?.documents || []).flatMap(d => d.printings.flatMap(p => p.pages.map(x => `${x.subset}/${x.codePage}`))));
/** 新しい割り当て（Printing）。pages: [{w, h, rotate}] */
function makePrinting(pages, scale, used, now) {
  const slots = allocate(pages.length, used);
  if (!slots) throw new Error("文書に割り当てられるコードが足りません");
  return { at: now, pages: pages.map((pg, k) => {
    const pl = place(pg.w, pg.h, scale);
    return { src: k + 1, subset: slots[k].subset, codePage: slots[k].page, paper: pl.paper, scale: pl.scale, offset: pl.offset, rotate: pg.rotate };
  }) };
}
/** 書き込みの線: セル座標 → 用紙の pt（左下原点）。太さはシートの描画と同じ（mm → pt） */
function inkLine(item, pp) {
  const pts = [];
  for (let i = 0; i < item.count; i++) {
    const q = pointFor(item.xs[i], item.ys[i], pp.paper[0], pp.paper[1]);
    pts.push([Math.round(q.x * 100) / 100, Math.round(q.y * 100) / 100]);
  }
  const mm = 0.25 + 0.35 * Math.min(1, Math.max(0, item.averageForce));
  return { points: pts, width: Math.round(mm * 72 / 25.4 * 100) / 100 };
}
/** 写しの出力ファイル名 */
function inkFileName(title, k) {
  const t = [...title].map(c => ("/\\:?*\"<>|#&'".includes(c) ? "_" : c)).join("").trim();
  const base = t || "文書";
  return k === 0 ? `${base}_書き込み.pdf` : `${base}_書き込み_写し${k + 1}.pdf`;
}

const api = { wordFromHex, variant, penBook, word, Raster, geometry, pointFor, rasterFor, fmt, adler32, zlibStored, zlibDeflate,
  makePrintable, worksheetPDF, drawRect, zoneRect, MONO_LINE, A4_LANDSCAPE, STORYBOARD_A4, OFFICIAL_SUBSETS, USABLE_SUBSETS, DOC_PEN_BOOKS,
  CAPACITY, MAX_PAGE, allocate, place, usedSlots, makePrinting, inkLine, inkFileName };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenNcode = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
