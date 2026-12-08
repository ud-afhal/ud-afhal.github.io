// 論文の紙（App/DocumentPDF.swift・Core/DocumentInk.swift の JavaScript 版）。pdf-lib（vendor/pdf-lib.min.js）と ncode.js を使う。
// - pageSizes: 原本の各ページの回転後の大きさと /Rotate
// - printPDF: 原本を割り当てどおりに縮小して置き、用紙全面にパターン（600 dpi、1 bit の ImageMask、K 100%）を重ねた印刷用 PDF
// - inkCopies / annotatedPDF: 論文の紙に書いた線を集め、刷ったとおりの用紙に原本を置いて一色（青）で重ねた PDF
// Swift 版とバイト単位では一致しない（PDF の書き手が違う）。見た目と、コード・座標（ncode.js で Swift と照合済み）で合わせる。
(function (root) {
"use strict";
const N = typeof module !== "undefined" && module.exports ? require("./ncode.js") : root.PenNcode;
const lib = () => (typeof module !== "undefined" && module.exports ? require("pdf-lib") : root.PDFLib);

const INK = [0.12, 0.31, 0.75];
const f = v => (Math.round(v * 1000) / 1000).toString();

async function load(bytes) {
  const { PDFDocument } = lib();
  try { return await PDFDocument.load(bytes, { updateMetadata: false }); }
  catch (e) { throw new Error("PDF を読めませんでした（パスワード付きの PDF は使えません）"); }
}
const rotationOf = p => (((p.getRotation().angle || 0) % 360) + 360) % 360;

/** 各ページの回転後の大きさ（pt）と /Rotate */
async function pageSizes(bytes) {
  const doc = await load(bytes);
  return doc.getPages().map(p => {
    const b = p.getCropBox(), r = rotationOf(p), swap = r === 90 || r === 270;
    return { w: swap ? b.height : b.width, h: swap ? b.width : b.height, rotate: r };
  });
}

/** 原ページを、回転を戻して刷ったときと同じ倍率と位置に置く描画命令。name: 埋め込んだページの XObject 名 */
function sourceOps(name, box, r, pp) {
  const bw = box.width, bh = box.height;
  const rw = r === 90 || r === 270 ? bh : bw, rh = r === 90 || r === 270 ? bw : bh;
  const m = r === 90 ? [0, -1, 1, 0, 0, bw] : r === 180 ? [-1, 0, 0, -1, bw, bh] : r === 270 ? [0, 1, -1, 0, bh, 0] : [1, 0, 0, 1, 0, 0];
  return `q 1 0 0 1 ${f(pp.offset[0])} ${f(pp.offset[1])} cm ${pp.scale} 0 0 ${pp.scale} 0 0 cm 0 0 ${f(rw)} ${f(rh)} re W n ${m.map(f).join(" ")} cm ${name} Do Q\n`;
}

async function placedDocument(original, pages, extra) {
  const { PDFDocument, PDFName } = lib();
  const src = await load(original);
  const srcPages = src.getPages();
  const out = await PDFDocument.create();
  for (const item of pages) {
    const pp = item.page || item;
    const sp = srcPages[pp.src - 1];
    if (!sp) throw new Error("PDF のページ数が登録時と違います");
    const box = sp.getCropBox();
    const emb = await out.embedPage(sp, { left: box.x, bottom: box.y, right: box.x + box.width, top: box.y + box.height });
    const page = out.addPage([pp.paper[0], pp.paper[1]]);
    const sname = page.node.newXObject("S", emb.ref);
    let ops = sourceOps(sname.toString(), box, rotationOf(sp), pp);
    ops += await extra(out, page, item);
    page.node.addContentStream(out.context.register(out.context.flateStream(ops)));
  }
  return out.save({ useObjectStreams: false });
}

/** 印刷用 PDF（割り当て printing、マークの大きさ marks: "dot2" | "full"） */
async function printPDF(original, printing, marks = "dot2") {
  const srcCount = (await load(original)).getPageCount();
  if (srcCount !== printing.pages.length) throw new Error("PDF のページ数が登録時と違います");
  return placedDocument(original, printing.pages, async (out, page, pp) => {
    const r = N.rasterFor(pp.subset, pp.codePage, pp.paper[0], pp.paper[1], marks);
    const img = out.context.register(out.context.flateStream(r.bytes, {
      Type: "XObject", Subtype: "Image", Width: r.width, Height: r.height, ImageMask: true, BitsPerComponent: 1, Decode: [1, 0], Interpolate: false,
    }));
    const pname = page.node.newXObject("P", img);
    return `q 0 0 0 1 k ${f(pp.paper[0])} 0 0 ${f(pp.paper[1])} 0 0 cm ${pname.toString()} Do Q\n`;
  });
}

/**
 * 各写しの書き込み（線のある写しだけ）。items: Stroke ID → StrokeItem（engine.js の organize の結果の items）
 * 戻り値 [{ document, printing（0 始まり）, pages: [{ page, lines }], fileName }]
 */
function inkCopies(docsFile, items) {
  const byPage = new Map();
  for (const it of items.values()) {
    const pg = it.stroke.page;
    if (!pg || !N.DOC_PEN_BOOKS.has(pg.book) || !it.count) continue;
    const k = `${pg.book}/${pg.page}`;
    if (!byPage.has(k)) byPage.set(k, []);
    byPage.get(k).push(it);
  }
  for (const list of byPage.values()) list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out = [];
  for (const doc of docsFile?.documents || []) doc.printings.forEach((pr, k) => {
    const pages = pr.pages.map(pp => ({ page: pp, lines: (byPage.get(`${N.penBook(pp.subset)}/${pp.codePage}`) || []).map(it => N.inkLine(it, pp)) }));
    if (!pages.some(p => p.lines.length)) return;
    out.push({ document: doc, printing: k, pages, fileName: N.inkFileName(doc.title, k) });
  });
  return out;
}
/** どの割り当てにも当たらない論文の紙の線の数 */
function unregisteredInk(docsFile, items) {
  const allocated = new Set((docsFile?.documents || []).flatMap(d => d.printings.flatMap(p => p.pages.map(x => `${N.penBook(x.subset)}/${x.codePage}`))));
  let n = 0;
  for (const it of items.values()) { const pg = it.stroke.page; if (pg && N.DOC_PEN_BOOKS.has(pg.book) && !allocated.has(`${pg.book}/${pg.page}`)) n += 1; }
  return n;
}

function inkOps(lines) {
  let s = `q ${INK.map(f).join(" ")} RG 1 J 1 j\n`;
  for (const l of lines) {
    const p0 = l.points[0];
    if (!p0) continue;
    s += `${f(l.width)} w ${f(p0[0])} ${f(p0[1])} m`;
    if (l.points.length === 1) s += ` ${f(p0[0] + 0.1)} ${f(p0[1])} l`;
    for (let i = 1; i < l.points.length; i++) s += ` ${f(l.points[i][0])} ${f(l.points[i][1])} l`;
    s += " S\n";
  }
  return s + "Q\n";
}

/** 書き込み入りの PDF（パターンなし）。withInk=false なら原本を置いただけ（.goodnotes の背景） */
function annotatedPDF(original, copy, withInk = true) {
  return placedDocument(original, copy.pages, async (out, page, item) => (withInk ? inkOps(item.lines) : ""));
}

/** .goodnotes: 線は GoodNotes のペンの線、紙面は背景の PDF（render.js の goodnotesWrite） */
async function goodnotesOf(original, copy) {
  const R = typeof module !== "undefined" && module.exports ? require("./render.js") : root.PenRender;
  const background = await annotatedPDF(original, copy, false);
  const pages = copy.pages.map(p => {
    const h = p.page.paper[1];
    return { widthPt: p.page.paper[0], heightPt: h, strokes: p.lines.map(l => ({ points: l.points.map(q => ({ x: q[0], y: h - q[1] })), width: l.width, color: INK })) };
  });
  return R.goodnotesWrite(copy.fileName.replace(/\.pdf$/, ""), background, pages);
}

async function sha1Hex(bytes) {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const d = await crypto.subtle.digest("SHA-1", bytes);
    return [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, "0")).join("");
  }
  return require("crypto").createHash("sha1").update(bytes).digest("hex");
}

/**
 * 原本を登録する。新しい documents.json と、文書（id・置き場所）を返す。
 * opts: { title, scale（1 か 0.85 など）, marks（"full" なら公式と同じ大きさ。省けば極小）, now, dayStamp（yyyyMMdd） }
 */
async function registerDocument(docsFile, original, opts) {
  const file = JSON.parse(JSON.stringify(docsFile || { documents: [] }));
  file.documents = file.documents || [];
  const pages = await pageSizes(original);
  const day = opts.dayStamp;
  const seq = file.documents.filter(d => d.id.startsWith(`d-${day}-`)).length + 1;
  const id = `d-${day}-${String(seq).padStart(2, "0")}`;
  const doc = { id, title: opts.title, source: `documents/${id}/original.pdf`, sourceHash: await sha1Hex(original),
    created: opts.now, scale: opts.scale ?? 1, printings: [] };
  if (opts.marks) doc.marks = opts.marks;
  doc.printings.push(N.makePrinting(pages, doc.scale, N.usedSlots(file), opts.now));
  file.documents.push(doc);
  return { file, doc };
}
/** 白紙から刷り直す（新しい割り当て） */
async function newPrinting(docsFile, id, original, now) {
  const file = JSON.parse(JSON.stringify(docsFile));
  const doc = file.documents.find(d => d.id === id);
  if (!doc) throw new Error("文書が見つかりません");
  doc.printings.push(N.makePrinting(await pageSizes(original), doc.scale, N.usedSlots(file), now));
  return { file, doc };
}
const remainingCodePages = docsFile => N.CAPACITY - N.usedSlots(docsFile).size;

const api = { pageSizes, printPDF, inkCopies, unregisteredInk, annotatedPDF, goodnotesOf, registerDocument, newPrinting, remainingCodePages, sha1Hex, sourceOps };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenDocuments = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
