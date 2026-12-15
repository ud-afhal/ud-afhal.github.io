// PenArchive 編成エンジンの JavaScript 版（試作）。
//
// Swift の Core（PenArchive.swiftpm/Core の Engine・PenLibrary の編成と出力・DigitRecognizer・Estimators・
// Corrections・Geometry）を移したもの。入力（raw・corrections.json・pins.json・settings.json・
// config/digit-templates.json）から、ノートの manifest を作る。
//
// 試作の範囲:
// - 全体の作り直しだけ（節目ごとの途中状態の保存と、変わった位置からの再生はしない）。
// - 出力は manifest の中身とフォルダの位置だけ（PDF・SVG・ページの JSON・レポート・cache は作らない）。
// - 数字の見本の学習（訂正から見本を足す）はしない。
// ブラウザ（<script src>）でも Node（require）でも動く。DOM は使わない。
(function (root) {
"use strict";

// ---------- 小道具 ----------

/** Swift の Double.rounded()（0.5 は 0 から遠いほうへ） */
const rnd = v => (v < 0 ? -Math.round(-v) : Math.round(v));
const rnd3 = v => Math.round(v * 1000) / 1000;
const hypot = (a, b) => Math.hypot(a, b);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const minStr = arr => arr.reduce((m, x) => (m === undefined || x < m ? x : m), undefined);

/** 実行ごとに変わらないハッシュ（FNV-1a 64bit を 2 系統。Geometry.swift の StableHasher） */
class StableHasher {
  constructor() { this.a = 0xcbf29ce484222325n; this.b = 0x84222325cbf29ce4n; }
  byte(v) {
    const M = 0xffffffffffffffffn, P = 0x100000001b3n;
    this.a = ((this.a ^ BigInt(v)) * P) & M;
    this.b = ((this.b ^ BigInt(v ^ 0x5a)) * P) & M;
  }
  int64(v) { let x = BigInt.asUintN(64, BigInt(v)); for (let i = 0; i < 8; i++) { this.byte(Number(x & 0xffn)); x >>= 8n; } }
  string(s) { for (const u of new TextEncoder().encode(s)) this.byte(u); this.int64(-7); }
  get short() { return ((this.a ^ (this.b >> 7n)) & 0xffffffffn).toString(16).padStart(8, "0"); }
}

const StrokeKey = {
  time: ms => String(Math.max(0, ms)).padStart(13, "0"),
  timeAnchor: ms => StrokeKey.time(ms) + "-",
  ms: key => { const v = parseInt(String(key).slice(0, 13), 10); return Number.isFinite(v) ? v : null; },
};

const monthFormatters = new Map();
/** その時刻の年月（"YYYY-MM"、タイムゾーンで決める。RawStore.month） */
function monthOf(ms, tz) {
  let f = monthFormatters.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" }); monthFormatters.set(tz, f); }
  const p = f.formatToParts(new Date(ms));
  return `${p.find(x => x.type === "year").value}-${p.find(x => x.type === "month").value}`;
}
const dayFormatters = new Map();
function dayStamp(ms, tz) {
  let f = dayFormatters.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }); dayFormatters.set(tz, f); }
  const p = f.formatToParts(new Date(ms));
  return ["year", "month", "day"].map(t => p.find(x => x.type === t).value).join("");
}

// ---------- データ定義（Model.swift） ----------

const SYMBOLS = ["Γ", "Δ", "Θ", "Λ", "Ξ", "Π", "Σ", "Υ", "Φ", "Ψ", "Ω"];
const isSymbol = s => SYMBOLS.includes(s);
const PLAIN_BINDER = "b-plain", MISC_BINDER = "b-misc";
const PLAIN_BINDER_TITLE = "正式ノート", MISC_BINDER_TITLE = "なんでもノート";
const NOTICE = "このファイルは自動生成です。直接編集しても次の処理で上書きされます。修正はライブラリ直下の corrections.json に書いてください。";

const isDigits = s => typeof s === "string" && s.length > 0 && s.length <= 4 && /^[0-9]+$/.test(s);
/** 宣言の値を記号と数字に分ける（"Γ3" → ["Γ", "3"]、"12" → [null, "12"]）。どちらでもなければ null */
function splitDecl(value) {
  if (!value) return null;
  const chars = [...value];
  if (isSymbol(chars[0])) {
    const rest = chars.slice(1).join("");
    return isDigits(rest) || rest === "" ? [chars[0], rest] : null;
  }
  return isDigits(value) ? [null, value] : null;
}
function isDeclaration(s) {
  if (s === "check") return true;
  const p = splitDecl(s);
  return !!p && (p[0] === null || p[1] !== "");
}

const DEFAULT_SETTINGS = {
  version: 3, noteGapHours: 2, epochGapMinutes: 30, paperFormatId: "a4-landscape", layoutMinGapSeconds: 2,
  layoutNewPageScore: 2, layoutContinueScore: 0.8, longCommandStrokeCells: 30, digitMaxDistance: 2.2,
  digitMinConfidence: 0.3, sendFormat: "pdf",
  // 前後の番号を手がかりにする幅。字ごとの距離が 1 位よりこれだけ大きくても、期待する番号（直前 +1 など）の読みを採る。0 で使わない
  digitContextMargin: 0.6,
};
function loadSettings(o) {
  const s = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (o && o[k] !== undefined && o[k] !== null) s[k] = o[k];
  if ((o?.version ?? 1) < 3) { if (s.digitMinConfidence === 0.12) s.digitMinConfidence = DEFAULT_SETTINGS.digitMinConfidence; s.version = 3; }
  return s;
}

const A4_LANDSCAPE = { id: "a4-landscape", name: "A4 横向き", widthCells: 125, heightCells: 88, pageSizeMm: [297, 210],
  originOffsetMm: [0, 0], signalZone: [107, 2, 123, 12], cellMm: 2.37 };
const zoneContains = (f, x, y) => x >= f.signalZone[0] && x <= f.signalZone[2] && y >= f.signalZone[1] && y <= f.signalZone[3];

// 論文の紙の書籍番号（Documents.swift の DocumentCodes.penBooks）。この書籍の線はノートに入れない
const OFFICIAL_SUBSETS = [0, 72, 100, 124, 10, 50, 2, 34, 88, 15, 23, 80, 40, 64, 42];
const PEN_BOOK_DELTA = [1730, 19, 50, 1, 2, 7, 15];
const PEN_BOOKS = new Set();
for (let s = 0; s < 128; s++) {
  if (OFFICIAL_SUBSETS.includes(s)) continue;
  let b = 551;
  for (let i = 0; i < 7; i++) if ((s >> i) & 1) b ^= PEN_BOOK_DELTA[i];
  PEN_BOOKS.add(b);
}

// ---------- 幾何（Geometry.swift） ----------

class Box {
  constructor() { this.minX = Infinity; this.minY = Infinity; this.maxX = -Infinity; this.maxY = -Infinity; }
  get isEmpty() { return this.minX > this.maxX; }
  get width() { return this.isEmpty ? 0 : this.maxX - this.minX; }
  get height() { return this.isEmpty ? 0 : this.maxY - this.minY; }
  add(p) { this.minX = Math.min(this.minX, p.x); this.maxX = Math.max(this.maxX, p.x); this.minY = Math.min(this.minY, p.y); this.maxY = Math.max(this.maxY, p.y); return this; }
  addBox(b) { if (b.isEmpty) return this; this.add({ x: b.minX, y: b.minY }); this.add({ x: b.maxX, y: b.maxY }); return this; }
  static of(pts) { const b = new Box(); for (const p of pts) b.add(p); return b; }
}

const Rotation = {
  all: [0, 90, 180, 270],
  toWriter(p, rot, w, h) {
    switch (rot) {
      case 90: return { x: p.y, y: w - p.x };
      case 180: return { x: w - p.x, y: h - p.y };
      case 270: return { x: h - p.y, y: p.x };
      default: return p;
    }
  },
  writerSize: (rot, w, h) => (rot === 90 || rot === 270 ? [h, w] : [w, h]),
  writerBottom(b, rot, w, h) {
    switch (rot) {
      case 90: return w - b.minX;
      case 180: return h - b.minY;
      case 270: return b.maxX;
      default: return b.maxY;
    }
  },
};

/** 編成エンジンが扱う Stroke（raw の Stroke に判定に使う量を添えたもの） */
class StrokeItem {
  constructor(s, fmt) {
    this.stroke = s;
    this.id = s.id;
    this.xs = s.x.map(v => v / 100);
    this.ys = s.y.map(v => v / 100);
    const head = parseInt(s.id.slice(0, 13), 10);
    this.start = Number.isFinite(head) ? head : s.t0;
    this.end = this.start + s.dt.reduce((a, b) => a + b, 0);
    const b = new Box();
    let inside = false, outside = false, len = 0, sx = 0, sy = 0;
    for (let i = 0; i < this.xs.length; i++) {
      b.add({ x: this.xs[i], y: this.ys[i] });
      if (zoneContains(fmt, this.xs[i], this.ys[i])) inside = true; else outside = true;
      if (i > 0) len += hypot(this.xs[i] - this.xs[i - 1], this.ys[i] - this.ys[i - 1]);
      sx += this.xs[i]; sy += this.ys[i];
    }
    this.box = b;
    this.zone = inside;
    this.crossing = inside && outside;
    this.length = len;
    const n = Math.max(1, this.xs.length);
    this.centroid = { x: sx / n, y: sy / n };
    this.averageForce = s.f && s.f.length ? s.f.reduce((a, b) => a + b, 0) / s.f.length / 1000 : 0.5;
  }
  get count() { return this.xs.length; }
  get first() { return this.xs.length ? { x: this.xs[0], y: this.ys[0] } : null; }
  get last() { const n = this.xs.length; return n ? { x: this.xs[n - 1], y: this.ys[n - 1] } : null; }
  writerPoints(rot, fmt) {
    const out = new Array(this.xs.length);
    for (let i = 0; i < this.xs.length; i++) out[i] = Rotation.toWriter({ x: this.xs[i], y: this.ys[i] }, rot, fmt.widthCells, fmt.heightCells);
    return out;
  }
}

// ---------- 向きとレイアウト（Estimators.swift） ----------

class OrientationEvidence {
  constructor() { this.horiz = 0; this.vert = 0; this.sumDx = 0; this.sumDy = 0; this.steps = 0; this.count = 0; this.lastCentroid = null; }
  clone() { const e = Object.assign(new OrientationEvidence(), this); e.lastCentroid = this.lastCentroid && [...this.lastCentroid]; return e; }
  add(s) {
    this.count += 1;
    const a = s.first, b = s.last;
    if (s.count >= 2 && s.length >= 3 && a && b) {
      const dx = b.x - a.x, dy = b.y - a.y;
      const chord = hypot(dx, dy);
      if (chord / s.length >= 0.9) {
        if (Math.abs(dx) > Math.abs(dy) * 2.5) this.horiz += chord; else if (Math.abs(dy) > Math.abs(dx) * 2.5) this.vert += chord;
      }
    }
    if (this.lastCentroid) {
      const dx = s.centroid.x - this.lastCentroid[0], dy = s.centroid.y - this.lastCentroid[1];
      if (hypot(dx, dy) < 8) { this.sumDx += dx; this.sumDy += dy; this.steps += 1; }
    }
    this.lastCentroid = [s.centroid.x, s.centroid.y];
  }
  /** [回転, 確信があるか]。材料がなければ null */
  estimate() {
    if (this.count <= 0) return null;
    const ax = Math.abs(this.sumDx), ay = Math.abs(this.sumDy);
    const lineEvidence = this.horiz + this.vert;
    const motionHorizontal = ax >= ay;
    const motionConfident = this.steps >= 5 && Math.max(ax, ay) >= 2 * Math.min(ax, ay) + 4;
    const linesConfident = lineEvidence >= 6 && Math.max(this.horiz, this.vert) >= lineEvidence * 0.7;
    let horizontalAxis, axisConfident;
    if (motionConfident) { horizontalAxis = motionHorizontal; axisConfident = true; }
    else if (linesConfident) { horizontalAxis = this.horiz >= this.vert; axisConfident = true; }
    else { horizontalAxis = motionHorizontal; axisConfident = false; }
    const along = horizontalAxis ? this.sumDx : this.sumDy;
    const rotation = horizontalAxis ? (along >= 0 ? 0 : 180) : (along >= 0 ? 90 : 270);
    const signConfident = Math.abs(along) >= 6 && this.steps >= 5;
    axisConfident = axisConfident && this.count >= 6;
    return [rotation, axisConfident && signConfident];
  }
  static estimate(strokes) { const e = new OrientationEvidence(); strokes.forEach(s => e.add(s)); return e.estimate(); }
}

class PageSummary {
  constructor(fmt) {
    this.w = Math.trunc(fmt.widthCells) + 4;
    this.h = Math.trunc(fmt.heightCells) + 4;
    this.bits = new Uint8Array((this.w * this.h + 7) >> 3);
    this.box = null;
    this.strokes = 0;
    this.evidence = new OrientationEvidence();
  }
  clone() {
    const p = Object.create(PageSummary.prototype);
    p.w = this.w; p.h = this.h; p.bits = this.bits.slice(); p.box = this.box && [...this.box];
    p.strokes = this.strokes; p.evidence = this.evidence.clone();
    return p;
  }
  get bounds() { const b = new Box(); if (this.box) { b.minX = this.box[0]; b.minY = this.box[1]; b.maxX = this.box[2]; b.maxY = this.box[3]; } return b; }
  add(s) {
    for (let i = 0; i < s.count; i++) {
      const cx = rnd(s.xs[i]) + 2, cy = rnd(s.ys[i]) + 2;
      const y0 = Math.max(0, cy - 1), y1 = Math.min(this.h - 1, cy + 1);
      const x0 = Math.max(0, cx - 1), x1 = Math.min(this.w - 1, cx + 1);
      if (y0 > y1 || x0 > x1) continue;
      for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) { const k = gy * this.w + gx; this.bits[k >> 3] |= 1 << (k & 7); }
    }
    const b = this.bounds.addBox(s.box);
    this.box = [b.minX, b.minY, b.maxX, b.maxY];
    this.strokes += 1;
    this.evidence.add(s);
  }
  covered(x, y) {
    const cx = rnd(x) + 2, cy = rnd(y) + 2;
    if (!(cx >= 0 && cx < this.w && cy >= 0 && cy < this.h)) return false;
    const k = cy * this.w + cx;
    return (this.bits[k >> 3] & (1 << (k & 7))) !== 0;
  }
}

const LayoutEstimator = {
  likelyAnotherSheet(page, windowStrokes, previousEnd, rotation, fmt) {
    if (windowStrokes.length < 10 || page.strokes <= 0) return false;
    const firstStroke = windowStrokes[0];
    const wh = Rotation.writerSize(rotation, fmt.widthCells, fmt.heightCells)[1];
    const pageBottom = Rotation.writerBottom(page.bounds, rotation, fmt.widthCells, fmt.heightCells);
    const ys = firstStroke.writerPoints(rotation, fmt).map(p => p.y);
    const startTop = ys.length ? Math.min(...ys) : 0;
    if (!(pageBottom > wh * 0.65 && startTop < wh * 0.3)) return false;
    const f = firstStroke.first;
    if (previousEnd && f && hypot(f.x - previousEnd.x, f.y - previousEnd.y) < 10) return false;
    let hits = 0, total = 0;
    for (const s of windowStrokes) for (let i = 0; i < s.count; i++) { total += 1; if (page.covered(s.xs[i], s.ys[i])) hits += 1; }
    return total > 0 && hits / total >= 0.6;
  },
  suspectMerged(strokes, rotation, fmt, minGapSeconds) {
    const wh = Rotation.writerSize(rotation, fmt.widthCells, fmt.heightCells)[1];
    let reachedBottom = false, prevEnd = null;
    for (const s of strokes) {
      const ys = s.writerPoints(rotation, fmt).map(p => p.y);
      if (!ys.length) continue;
      const top = Math.min(...ys), bottom = Math.max(...ys);
      if (reachedBottom && prevEnd !== null && (s.start - prevEnd) / 1000 >= minGapSeconds && top < wh * 0.25) return s.id;
      if (bottom > wh * 0.7) reachedBottom = true;
      prevEnd = s.end;
    }
    return null;
  },
};

// ---------- 数字の認識（DigitRecognizer.swift） ----------

const SAMPLE_COUNT = 32;
const CHECK_LABEL = "check";

function isStrikeCandidate(s) {
  if (s.length < 2) return false;
  const a = s[0], b = s[s.length - 1];
  let length = 0;
  for (let k = 1; k < s.length; k++) length += hypot(s[k].x - s[k - 1].x, s[k].y - s[k - 1].y);
  const dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
  if (!(length > 0 && dx >= 1)) return false;
  return hypot(dx, dy) / length >= 0.8 && dy <= dx * Math.tan(30 * Math.PI / 180);
}

/** 取り消し線を探す。{lines:Set, struck:Set} */
function strikes(strokes, excluding = new Set()) {
  const boxes = strokes.map(s => Box.of(s));
  const candidates = strokes.map((_, i) => i).filter(i => !excluding.has(i) && isStrikeCandidate(strokes[i]));
  const result = { lines: new Set(), struck: new Set() };
  const all = () => new Set([...result.lines, ...result.struck]);
  if (!candidates.length) return result;
  const angle = i => {
    const s = strokes[i];
    let dx = s[s.length - 1].x - s[0].x, dy = s[s.length - 1].y - s[0].y;
    if (dx < 0) { dx = -dx; dy = -dy; }
    return Math.atan2(dy, dx);
  };
  const yAt = (i, x) => {
    const a = strokes[i][0], b = strokes[i][strokes[i].length - 1];
    if (!(Math.abs(b.x - a.x) > 1e-9)) return (a.y + b.y) / 2;
    const t = Math.min(1, Math.max(0, (x - a.x) / (b.x - a.x)));
    return a.y + (b.y - a.y) * t;
  };
  const used = new Set();
  const candidateSet = new Set(candidates);
  const victims = (lines, exclude) => {
    const span = new Box();
    lines.forEach(l => span.addBox(boxes[l]));
    const shortest = lines.length ? Math.min(...lines.map(l => boxes[l].width)) : 0;
    const resAll = all();
    return strokes.map((_, j) => j).filter(j => {
      const shortCandidate = candidateSet.has(j) && boxes[j].width < 0.6 * shortest && !lines.includes(j);
      if (!(!exclude.has(j) || shortCandidate) || resAll.has(j) || boxes[j].isEmpty) return false;
      const b = boxes[j];
      const cx = (b.minX + b.maxX) / 2;
      if (!(cx >= span.minX && cx <= span.maxX)) return false;
      const margin = Math.max(b.height * 0.2, 0.2);
      return lines.some(l => { const y = yAt(l, cx); return y >= b.minY - margin && y <= b.maxY + margin; });
    });
  };
  // 二重線
  candidates.forEach((i, n) => {
    if (used.has(i)) return;
    for (const j of candidates.slice(n + 1)) {
      if (used.has(j)) continue;
      if (!(Math.abs(angle(i) - angle(j)) <= 15 * Math.PI / 180)) continue;
      const lo = Math.max(boxes[i].minX, boxes[j].minX), hi = Math.min(boxes[i].maxX, boxes[j].maxX);
      if (!(hi - lo >= 0.5 * Math.min(boxes[i].width, boxes[j].width))) continue;
      const v = victims([i, j], new Set([...candidateSet, ...all()]));
      if (!(v.length && v.some(k => k < Math.max(i, j)))) continue;
      const u = new Box(); v.forEach(k => u.addBox(boxes[k]));
      const pairWidth = Math.max(boxes[i].maxX, boxes[j].maxX) - Math.min(boxes[i].minX, boxes[j].minX);
      if (!(pairWidth >= 0.8 * Math.max(u.width, 0.6 * u.height))) continue;
      result.lines.add(i); result.lines.add(j);
      v.forEach(k => result.struck.add(k));
      used.add(i); used.add(j);
      break;
    }
  });
  // 長い 1 本
  for (const i of candidates) {
    if (used.has(i)) continue;
    const v = victims([i], new Set([...candidateSet, ...all()]));
    if (!(v.length && v.some(k => k < i))) continue;
    const u = new Box(); v.forEach(k => u.addBox(boxes[k]));
    const line = boxes[i];
    const w = Math.max(u.width, 0.6 * u.height);
    const over = 0.1 * w;
    const cx = (u.minX + u.maxX) / 2;
    if (!(line.width >= 1.2 * w && line.minX <= cx - w / 2 - over && line.maxX >= cx + w / 2 + over)) continue;
    result.lines.add(i);
    v.forEach(k => result.struck.add(k));
    used.add(i);
  }
  // 消した印の範囲に中心がある残りの画
  if (result.lines.size) {
    const u = new Box(); result.struck.forEach(k => u.addBox(boxes[k]));
    const span = new Box(); result.lines.forEach(k => span.addBox(boxes[k]));
    const m = u.height * 0.2;
    strokes.forEach((_, j) => {
      if (all().has(j) || boxes[j].isEmpty) return;
      const b = boxes[j];
      const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
      if (cx >= span.minX && cx <= span.maxX && cy >= u.minY - m && cy <= u.maxY + m) result.struck.add(j);
    });
  }
  return result;
}
const strikeAll = st => new Set([...st.lines, ...st.struck]);

function openLoopRatio(stroke) {
  if (!stroke.length) return 0;
  const a = stroke[0], b = stroke[stroke.length - 1];
  const box = Box.of(stroke);
  const size = Math.max(box.width, box.height);
  if (!(size > 0)) return 0;
  return hypot(b.x - a.x, b.y - a.y) / size;
}

/** 書き手の x 方向の重なりで画を桁ごとにまとめる（添字の組） */
function segmentIndices(strokes) {
  const items = [];
  strokes.forEach((s, i) => { if (s.length) items.push([Box.of(s), i]); });
  // Swift の sorted は安定ではないが、同じ minX の画はほぼない
  items.sort((p, q) => p[0].minX - q[0].minX);
  const all = new Box(); items.forEach(it => all.addBox(it[0]));
  const tolerance = Math.max(0.3, all.height * 0.08);
  const groups = [];
  for (const [b, s] of items) {
    const last = groups[groups.length - 1];
    if (last) {
      const overlap = Math.min(last[0].maxX, b.maxX) - Math.max(last[0].minX, b.minX);
      const narrow = Math.min(last[0].width, b.width);
      if (overlap > -tolerance && (overlap > narrow * 0.25 || narrow < tolerance * 3)) { last[0].addBox(b); last[1].push(s); continue; }
    }
    const nb = new Box().addBox(b);
    groups.push([nb, [s]]);
  }
  return groups.map(g => g[1]);
}

function resample(strokes, n) {
  const ss = strokes.filter(s => s.length);
  if (!ss.length) return [];
  let total = 0;
  for (const s of ss) if (s.length > 1) for (let i = 1; i < s.length; i++) total += hypot(s[i].x - s[i - 1].x, s[i].y - s[i - 1].y);
  if (total <= 1e-9) return Array.from({ length: n }, () => ss[0][0]);
  const interval = total / (n - 1);
  const out = [ss[0][0]];
  let acc = 0;
  for (const s of ss) {
    if (s.length <= 1) continue;
    let prev = s[0], i = 1;
    while (i < s.length) {
      const cur = s[i];
      const d = hypot(cur.x - prev.x, cur.y - prev.y);
      if (acc + d >= interval && d > 0) {
        const r = (interval - acc) / d;
        const q = { x: prev.x + r * (cur.x - prev.x), y: prev.y + r * (cur.y - prev.y) };
        out.push(q); prev = q; acc = 0;
      } else { acc += d; prev = cur; i += 1; }
    }
  }
  const lastS = ss[ss.length - 1], last = lastS[lastS.length - 1];
  while (out.length < n) out.push(last);
  return out.length > n ? out.slice(0, n) : out;
}

function normalize(strokes) {
  let pts = resample(strokes, SAMPLE_COUNT);
  if (!pts.length) return [];
  const b = Box.of(pts);
  const size = Math.max(b.width, b.height, 1e-6);
  pts = pts.map(p => ({ x: (p.x - b.minX) / size, y: (p.y - b.minY) / size }));
  let cx = 0, cy = 0;
  for (const p of pts) cx += p.x; cx /= pts.length;
  for (const p of pts) cy += p.y; cy /= pts.length;
  return pts.map(p => ({ x: p.x - cx, y: p.y - cy }));
}

function cloud(a, b, start, n) {
  const matched = new Array(n).fill(false);
  let sum = 0, i = start;
  do {
    let minD = Infinity, index = 0;
    for (let j = 0; j < n; j++) {
      if (matched[j]) continue;
      const dx = a[i].x - b[j].x, dy = a[i].y - b[j].y;
      const d = Math.sqrt(dx * dx + dy * dy);   // Math.hypot より速い（最後の桁の違いは照合に効かない）
      if (d < minD) { minD = d; index = j; }
    }
    matched[index] = true;
    const weight = 1 - ((i - start + n) % n) / n;
    sum += weight * minD;
    i = (i + 1) % n;
  } while (i !== start);
  return sum;
}
function cloudDistance(a, b) {
  const n = Math.min(a.length, b.length);
  if (n <= 0) return Infinity;
  const step = Math.max(1, Math.trunc(Math.sqrt(n) * 0.5));
  let best = Infinity;
  for (let i = 0; i < n; i += step) best = Math.min(best, cloud(a, b, i, n), cloud(b, a, i, n));
  return best;
}

/** 汎用の初期テンプレート（BuiltInDigits） */
const BUILT_IN_DIGITS = (() => {
  const out = [];
  const add = (label, strokes) => out.push({ label, strokes: strokes.map(s => s.map(p => [p.x, p.y])), userSample: false });
  const arc = (cx, cy, rx, ry, a0, a1, n = 16) => {
    const r = [];
    for (let k = 0; k <= n; k++) { const a = (a0 + (a1 - a0) * k / n) * Math.PI / 180; r.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) }); }
    return r;
  };
  const line = pts => pts.map(([x, y]) => ({ x, y }));
  add("0", [arc(0.3, 0.5, 0.28, 0.5, -90, 270, 24)]);
  add("0", [arc(0.3, 0.5, 0.22, 0.5, -100, 250, 24)]);
  add("1", [line([[0.5, 0], [0.5, 1]])]);
  add("1", [line([[0.3, 0.2], [0.5, 0], [0.5, 1]])]);
  add("1", [line([[0.3, 0.2], [0.5, 0], [0.5, 1]]), line([[0.3, 1], [0.7, 1]])]);
  add("2", [arc(0.5, 0.28, 0.4, 0.28, 200, 380).concat(line([[0.12, 1], [0.95, 1]]))]);
  add("2", [arc(0.5, 0.3, 0.4, 0.3, 190, 400).concat(line([[0.1, 1], [0.95, 0.98]]))]);
  add("3", [arc(0.45, 0.25, 0.4, 0.25, 200, 450).concat(arc(0.45, 0.75, 0.45, 0.25, -90, 160))]);
  add("3", [line([[0.1, 0], [0.85, 0], [0.4, 0.42]]).concat(arc(0.45, 0.72, 0.45, 0.28, -80, 160))]);
  add("4", [line([[0.65, 0], [0.05, 0.68], [0.95, 0.68]]), line([[0.68, 0.3], [0.68, 1]])]);
  add("4", [line([[0.6, 0], [0.05, 0.68], [0.95, 0.68]]), line([[0.68, 0], [0.68, 1]])]);
  add("4", [line([[0.1, 0], [0.05, 0.6], [0.9, 0.6]]), line([[0.7, 0], [0.7, 1]])]);
  add("5", [line([[0.85, 0]]).concat(line([[0.2, 0], [0.15, 0.45]]), arc(0.45, 0.7, 0.42, 0.3, -150, 160))]);
  add("5", [line([[0.15, 0], [0.12, 0.45]]).concat(arc(0.45, 0.7, 0.42, 0.3, -150, 160)), line([[0.15, 0], [0.85, 0]])]);
  add("6", [arc(0.9, 0.7, 0.8, 0.7, -100, -170, 8).concat(arc(0.45, 0.72, 0.38, 0.28, 180, 540))]);
  add("6", [line([[0.75, 0], [0.3, 0.4], [0.12, 0.75]]).concat(arc(0.45, 0.74, 0.36, 0.26, 180, 520))]);
  add("7", [line([[0.05, 0], [0.95, 0], [0.35, 1]])]);
  add("7", [line([[0.05, 0.1], [0.05, 0], [0.95, 0], [0.4, 1]])]);
  add("7", [line([[0.05, 0], [0.95, 0], [0.4, 1]]), line([[0.3, 0.5], [0.85, 0.5]])]);
  add("8", [arc(0.5, 0.25, 0.32, 0.25, 0, -270, 12).concat(arc(0.5, 0.73, 0.4, 0.27, -90, 270, 16), arc(0.5, 0.25, 0.32, 0.25, 90, 0, 6))]);
  add("8", [arc(0.5, 0.25, 0.3, 0.25, 0, 360, 14), arc(0.5, 0.74, 0.4, 0.26, -90, 270, 16)]);
  add("9", [arc(0.45, 0.28, 0.38, 0.28, 0, -360, 18).concat(line([[0.83, 0.28], [0.75, 1]]))]);
  add("9", [arc(0.45, 0.28, 0.38, 0.28, 10, -350, 18).concat(line([[0.83, 0.3], [0.83, 1]]))]);
  const c = CHECK_LABEL;
  add(c, [line([[0, 0], [1, 1]]), line([[1, 0], [0, 1]])]);
  add(c, [line([[0, 0.15], [1, 0.85]]), line([[1, 0], [0, 1]])]);
  add(c, [line([[0, 0], [1, 0.7]]), line([[1, 0], [0, 0.7]])]);
  add(c, [line([[1, 0], [0.55, 0.5]]).concat(arc(0.27, 0.55, 0.27, 0.4, 60, 330, 18), line([[0.55, 0.5], [0.95, 1]]))]);
  add(c, [line([[1, 0], [0.6, 0.45]]).concat(arc(0.3, 0.5, 0.3, 0.32, 50, 320, 18), line([[0.6, 0.45], [1, 0.8]]))]);
  return out;
})();

class DigitRecognizer {
  constructor(userTemplates = []) {
    this.prepared = BUILT_IN_DIGITS.concat(userTemplates).map(t => ({
      label: t.label, cloud: normalize(t.strokes.map(s => s.map(p => ({ x: p[0], y: p[1] })))),
      userSample: !!t.userSample, isSymbol: isSymbol(t.label),
    }));
    this.hasSymbolTemplates = this.prepared.some(p => p.isSymbol);
  }
  read(strokes, crossing, maxDistance) {
    const st = strikes(strokes, new Set(crossing.map((c, i) => (c ? i : -1)).filter(i => i >= 0)));
    if (st.lines.size) {
      const all = strikeAll(st);
      const keep = strokes.map((_, i) => i).filter(i => !all.has(i));
      if (!keep.length) return { text: null, confidence: 1, isBar: false, distances: [], struck: strokes.length, cancelled: true, isCheckMark: false };
      const r = this.readPlain(keep.map(i => strokes[i]), keep.map(i => (i < crossing.length ? crossing[i] : false)), maxDistance);
      r.struck = all.size;
      return r;
    }
    return this.readPlain(strokes, crossing, maxDistance);
  }
  readPlain(strokes, crossing, maxDistance) {
    const R = (text, confidence, isBar, distances, extra = {}) => ({ text, confidence, isBar, distances, struck: 0, cancelled: false, isCheckMark: false, ...extra });
    const indexGroups = segmentIndices(strokes);
    for (const g of indexGroups) {
      if (g.length !== 1) continue;
      const i = g[0];
      if (!(i < crossing.length && crossing[i])) continue;
      const b = Box.of(strokes[i]);
      if (b.width >= 3 && b.height <= b.width * 0.3) return R(null, 1, true, []);
    }
    const groups = indexGroups.map(g => g.map(i => strokes[i]));
    if (!groups.length || groups.length > (this.hasSymbolTemplates ? 4 : 3)) return R(null, 0.5, false, []);
    let text = "", minConf = 1;
    const dists = [], ranks = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const allowSymbol = gi === 0 && groups.length >= 2 && this.hasSymbolTemplates;
      const c = this.classify(g, allowSymbol, groups.length === 1);
      if (!c) return R(null, 0.5, false, dists);
      const [label, d1, d2, top] = c;
      dists.push(d1);
      // 字ごとの上位の読み（チェックは除く。距離の上限を超えるものも除く）。前後の番号の手がかり・直す候補に使う
      ranks.push(top.filter(([l, d]) => l !== CHECK_LABEL && d <= maxDistance).slice(0, 3).map(([l, d]) => [l, rnd3(d)]));
      if (label === CHECK_LABEL && d1 <= maxDistance) return R(null, 0.5, false, dists, { isCheckMark: true });
      if (label === "0" && g.length === 1 && openLoopRatio(g[0]) > 0.6) return R(null, 0.5, false, dists);
      const margin = Number.isFinite(d2) && d2 > 0 ? Math.max(0, 1 - d1 / d2) : 1;
      const closeness = Math.max(0, 1 - d1 / maxDistance);
      if (d1 > maxDistance) return R(null, Math.min(0.5, 1 - closeness), false, dists);
      text += label;
      minConf = Math.min(minConf, Math.min(1, margin * 2) * 0.6 + closeness * 0.4);
    }
    return R(text, minConf, false, dists, { ranks });
  }
  classify(strokes, symbols, checks) {
    const c = normalize(strokes);
    if (!c.length || !this.prepared.length) return null;
    const best = new Map();
    for (const t of this.prepared) {
      if (!((symbols || !t.isSymbol) && (checks || t.label !== CHECK_LABEL))) continue;
      let d = cloudDistance(c, t.cloud);
      if (t.userSample) d *= 0.9;
      if (d < (best.has(t.label) ? best.get(t.label) : Infinity)) best.set(t.label, d);
    }
    const sorted = [...best.entries()].sort((a, b) => a[1] - b[1]);
    if (!sorted.length) return null;
    return [sorted[0][0], sorted[0][1], sorted.length > 1 ? sorted[1][1] : Infinity, sorted];
  }
}

/** 位置つきの数字の見本。コマンドの位置ごとに、それより前に使い始めた見本だけで読む */
class DigitBank {
  constructor(templates, maxDistance) {
    this.global = templates.filter(t => t.from == null);
    this.positional = templates.filter(t => t.from != null)
      .sort((a, b) => cmp(a.from, b.from) || cmp(a.source ?? "", b.source ?? ""));
    this.maxDistance = maxDistance;
    this.cache = new Map();
    this.globalHash = null;
  }
  static hashText(t) { const h = new StableHasher(); h.string(t); return h.short + h.a.toString(16); }
  /** その位置のコマンドを読む認識器と、使う見本の組の指紋（認識結果の覚え書きのキーに使う） */
  recognizerAt(key) {
    let n = 0;
    while (n < this.positional.length && this.positional[n].from < key) n += 1;
    let r = this.cache.get(n);
    if (!r) {
      if (this.globalHash == null) this.globalHash = DigitBank.hashText(JSON.stringify(this.global));
      const ids = this.positional.slice(0, n).map(t => `${t.from}|${t.source ?? ""}|${t.label}|${DigitBank.hashText(JSON.stringify(t.strokes))}`);
      const fp = DigitBank.hashText([RECOGNIZER_VERSION, this.globalHash, String(this.maxDistance), ...ids].join("\n"));
      r = { recognizer: new DigitRecognizer(this.global.concat(this.positional.slice(0, n))), fingerprint: fp };
      this.cache.set(n, r);
    }
    return r;
  }
}
/** 認識の手順を変えたら上げる（ブラウザに残した認識結果の覚え書きを使わなくなる） */
const RECOGNIZER_VERSION = "js-2";

// ---------- 訂正と固定（Corrections.swift） ----------

function timeKey(iso) {
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.test(iso)) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? StrokeKey.timeAnchor(rnd(t)) : null;
}

class CorrectionIndex {
  constructor(file) {
    this.virtuals = []; this.reads = new Map(); this.numbers = new Map(); this.orientations = new Map();
    this.excludedPages = new Set(); this.orders = []; this.moves = []; this.merges = []; this.titles = new Map();
    this.excludedNotes = new Set(); this.oks = new Set(); this.invalid = [];
    (file?.items || []).forEach((c, i) => {
      const label = `corrections.json の ${i + 1} 番目`;
      const position = () => {
        if (c.before != null) return [c.before, false];
        if (c.time != null) {
          const k = timeKey(c.time);
          if (k) return [k, true];
          this.invalid.push(`${label}: time を読めません（例: 2026-12-05T10:00:00+09:00）`);
        }
        return null;
      };
      if (c.newBinder === true) {
        if (!(c.symbol && isSymbol(c.symbol))) { this.invalid.push(`${label}: symbol は ${SYMBOLS.join(" ")} のどれか`); return; }
        const p = position(); if (!p) { this.invalid.push(`${label}: newBinder には before か time が必要`); return; }
        this.virtuals.push({ key: p[0], kind: "rebind", value: c.symbol, order: i });
      } else if (c.write != null) {
        if (!(c.write === "close" || isDeclaration(c.write))) { this.invalid.push(`${label}: write は数字・記号つきの数字（Γ3 など）・"check"・"close"`); return; }
        const p = position(); if (!p) { this.invalid.push(`${label}: write には before か time が必要`); return; }
        this.virtuals.push({ key: p[0], kind: "write", value: c.write, order: i });
      } else if (c.split === true) {
        const p = position(); if (!p) { this.invalid.push(`${label}: split には before か time が必要`); return; }
        this.virtuals.push({ key: p[0], kind: "split", order: i });
      } else if (c.join === true) {
        if (c.before == null) { this.invalid.push(`${label}: join には before が必要`); return; }
        this.virtuals.push({ key: c.before, kind: "join", order: i });
      } else if (c.read != null) {
        if (c.command == null) { this.invalid.push(`${label}: read には command が必要`); return; }
        if (!(c.read === "none" || isDeclaration(c.read))) { this.invalid.push(`${label}: read は数字・記号つきの数字・"check"・"none"`); return; }
        this.reads.set(c.command, c.read);
      } else if (c.pageOf != null) {
        const s = c.pageOf;
        let used = false;
        if (c.number != null) {
          if (isDigits(c.number) && !c.number.startsWith("0")) { this.numbers.set(s, c.number); used = true; }
          else { this.invalid.push(`${label}: number は 0 で始まらない数字`); return; }
        }
        if (c.note != null) { this.moves.push([s, c.note, i]); used = true; }
        if (c.orientation != null) {
          if (Rotation.all.includes(c.orientation)) { this.orientations.set(s, c.orientation); used = true; }
          else { this.invalid.push(`${label}: orientation は 0 / 90 / 180 / 270`); return; }
        }
        if (c.exclude === true) { this.excludedPages.add(s); used = true; }
        if (c.after != null) { this.orders.push([s, c.after]); used = true; }
        if (c.into != null) { this.merges.push([s, c.into]); used = true; }
        if (!used) this.invalid.push(`${label}: pageOf に対する指定がありません`);
      } else if ((c.note ?? c.binder) != null) {
        const n = c.note ?? c.binder;
        if (typeof c.title === "string" && c.title.trim() !== "") this.titles.set(n, c.title);
        else if (c.exclude === true && c.note != null) this.excludedNotes.add(n);
        else this.invalid.push(`${label}: ${c.note != null ? "note" : "binder"} に対する指定がありません`);
      } else if (c.ok != null) {
        this.oks.add(c.ok);
      } else {
        this.invalid.push(`${label}: 解釈できません`);
      }
    });
    // 同じ位置では、ファイルに書かれた順に適用する
    this.virtuals.sort((a, b) => cmp(a.key, b.key) || a.order - b.order);
  }
}

class PinIndex {
  constructor(p) {
    this.frozen = new Map(); this.strokePage = new Map(); this.pageNoteId = new Map(); this.pinnedPages = new Map();
    this.eventKeys = new Map(); this.sentByNote = new Map();
    for (const f of p?.frozen || []) {
      const nb = f.note;
      this.frozen.set(nb.id, f);
      for (const s of nb.pages || []) {
        this.pinnedPages.set(s.id, s); this.pageNoteId.set(s.id, nb.id);
        for (const id of s.strokes || []) this.strokePage.set(id, s.id);
      }
      for (const e of nb.events || []) this.eventKeys.set(e.key, nb.id);
    }
    for (const r of p?.sent || []) {
      for (const s of r.pages || []) {
        this.pinnedPages.set(s.id, s); this.pageNoteId.set(s.id, r.note);
        for (const id of s.strokes || []) this.strokePage.set(id, s.id);
        if (!this.sentByNote.has(r.note)) this.sentByNote.set(r.note, []);
        this.sentByNote.get(r.note).push(s);
      }
    }
  }
  isFrozenNote(id) { return id != null && this.frozen.has(id); }
  isPinnedPage(id) { return id != null && this.pinnedPages.has(id); }
}

// ---------- 編成エンジン（Engine.swift） ----------

const clone = o => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));

function newNote(id, title, kind, binder, opened, extra = {}) {
  return { notice: NOTICE, version: 3, id, title, kind, binder, opened, pages: [], events: [], pending: [], ...extra };
}
function newPage(id, created, reason, number = null) {
  const p = { id, created, reason, strokes: [], orientation: 0 };
  if (number != null) { p.number = number; p.numberKey = created; }
  return p;
}
const isTransient = p => p.strokes.length === 0 && p.number == null;
const hasContent = n => n.pages.some(p => p.strokes.length > 0);

class Engine {
  constructor(notes, ctx, items) {
    this.notes = notes;
    this.ctx = ctx;
    this.items = items;               // Stroke ID → StrokeItem（loader の代わり）
    this.state = {
      started: false, openNote: null, current: null, symbolBinder: new Map(), latestNote: new Map(), epochStart: "",
      summary: null, lastEnd: null, lastSeenEnd: null, lastPoint: null, lastOrientation: 0, lastWasZone: false,
      inNoneGroup: false, justDeclared: false, pendingCommand: [], nextReason: null,
    };
    this.touched = new Set();
    this.summaries = new Map();
    this.splitOrigin = new Map();     // 訂正 split で作ったページ → { from: 分けたもとのページ, order: 訂正の順 }
    this.epochGapMs = Math.trunc(ctx.settings.epochGapMinutes * 60000);
    this.minGapMs = Math.trunc(ctx.settings.layoutMinGapSeconds * 1000);
    this.stats = { events: 0, outOfRange: 0, recognized: 0 };
    this.readLog = [];                // 宣言ごとの読み（形だけ・前後の番号を使ったもの）。認識の評価に使う
    this.reindex();
  }

  reindex() {
    this.noteIndex = new Map(); this.pageNote = new Map();
    this.notes.forEach((nb, i) => { this.noteIndex.set(nb.id, i); for (const s of nb.pages) this.pageNote.set(s.id, i); });
  }
  locate(pageId) {
    if (pageId == null) return null;
    const n = this.pageNote.get(pageId);
    if (n === undefined) return null;
    const pages = this.notes[n].pages;
    for (let i = pages.length - 1; i >= 0; i--) if (pages[i].id === pageId) return [n, i];
    return null;
  }
  isFrozen(id) { return this.ctx.pins.isFrozenNote(id); }
  frozenClose(id) { return this.ctx.pins.frozen.get(id)?.note.closed ?? null; }
  monthOf(key) { return monthOf(StrokeKey.ms(key) ?? 0, this.ctx.timeZone); }
  load(ids) { const m = new Map(); for (const id of ids) { const s = this.items.get(id); if (s) m.set(id, s); } return m; }

  // ---- 再生 ----

  run(steps) {
    this.steps = steps;
    this.pos = 0;
    while (this.pos < steps.length) {
      this.process(steps[this.pos]);
      this.state.started = true;
      this.pos += 1;
    }
  }
  peek(i) { return this.steps[this.pos + i] || null; }

  isCommandStart(s) {
    if (this.ctx.pins.eventKeys.has(s.id)) return true;
    return this.ctx.corrections.reads.get(s.id) !== "none";
  }

  process(step) {
    let joinHere = false;
    for (const v of step.virtuals) {
      switch (v.kind) {
        case "join": joinHere = true; break;
        case "rebind": this.state.symbolBinder.delete(v.value); break;
        case "split":
          if (this.state.pendingCommand.length) this.finalizeCommand(false);
          if (this.ctx.pins.eventKeys.has(v.key)) this.applyPinnedEvent(v.key);
          else this.applySplit(v.key, this.monthOf(v.key), v.order);
          break;
        case "write":
          if (this.state.pendingCommand.length) this.finalizeCommand(false);
          if (this.ctx.pins.eventKeys.has(v.key)) this.applyPinnedEvent(v.key);
          else this.interpret({ value: v.value, key: v.key, source: "virtual", items: [], reading: null, rotation: null,
            time: StrokeKey.ms(v.key) ?? 0, month: this.monthOf(v.key) });
          break;
      }
    }
    if (step.stroke) this.processStroke(step.stroke, joinHere);
  }

  processStroke(s, joinHere) {
    const f = this.ctx.format, st = this.state;
    if (s.box.minX < -1 || s.box.minY < -1 || s.box.maxX > f.widthCells + 1 || s.box.maxY > f.heightCells + 1) this.stats.outOfRange += 1;
    if (s.zone) { if (!st.lastWasZone) st.inNoneGroup = !this.isCommandStart(s); } else st.inNoneGroup = false;
    const isCommand = s.zone && !st.inNoneGroup;
    const previousSeenEnd = st.lastSeenEnd;
    if (st.epochStart === "" || previousSeenEnd === null || s.start - previousSeenEnd >= this.epochGapMs) st.epochStart = s.id;
    st.lastWasZone = s.zone;
    st.lastSeenEnd = s.end;
    if (isCommand) { st.pendingCommand.push(s.id); return; }
    if (st.pendingCommand.length) this.finalizeCommand(true);
    this.placeDrawing(s, joinHere, previousSeenEnd);
  }

  /** 現在位置から先、次の節目までの描画 Stroke（最大 limit 本） */
  forward(currentIsDrawing, limit) {
    const out = [];
    let prevZone = false, prevEnd = null, inNone = false, i = 0, step;
    while (out.length < limit && (step = this.peek(i))) {
      if (i > 0 && step.hasWrite) break;
      const s = step.stroke;
      if (s) {
        if (i === 0) {
          if (currentIsDrawing) out.push(s);
          prevZone = s.zone;
          inNone = currentIsDrawing && s.zone;
        } else {
          if (prevEnd !== null && s.start - prevEnd >= this.epochGapMs) break;
          if (s.zone) {
            if (!prevZone) inNone = !this.isCommandStart(s);
            if (!inNone) break;
          } else inNone = false;
          out.push(s);
          prevZone = s.zone;
        }
        prevEnd = s.end;
      }
      i += 1;
    }
    return out;
  }

  // ---- コマンド ----

  finalizeCommand(currentIsDrawing) {
    const st = this.state, ctx = this.ctx;
    const ids = st.pendingCommand;
    st.pendingCommand = [];
    if (!ids.length) return;
    const key = ids[0];
    const items = ids.map(id => this.items.get(id)).filter(Boolean);
    if (!items.length) return;
    if (ctx.pins.eventKeys.has(key)) { this.applyPinnedEvent(key); return; }
    const time = Math.max(...items.map(x => x.end));
    const month = this.monthOf(key);
    const segment = this.forward(currentIsDrawing, 300);
    let rotation = st.lastOrientation;
    if (segment.length >= 3) { const e = OrientationEvidence.estimate(segment); if (e) rotation = e[0]; }
    // 宣言そのものの書き順で向きが決まるときは、それを使う（後の本文の動きより確か。図のページや逆さまの紙でも外れにくい）
    const own = Engine.declarationDirection(items);
    if (own != null) rotation = own;
    const readItems = Engine.lastDeclaration(items, rotation, ctx.format);
    let reading = this.recognize(readItems, rotation);
    let fallbackFrom = null;
    if (own == null && reading.text == null && !reading.isBar && !reading.cancelled && rotation !== st.lastOrientation) {
      const alt = this.recognize(Engine.lastDeclaration(items, st.lastOrientation, ctx.format), st.lastOrientation);
      if (alt.text != null) { fallbackFrom = rotation; rotation = st.lastOrientation; reading = alt; }
    }
    // 前後の番号を手がかりにする: 形の差が小さいときだけ、期待する番号の読みを採る
    const shapeText = reading.text;
    const contextText = this.contextChoice(reading);
    if (contextText != null) reading = { ...reading, text: contextText };
    this.readLog.push({ key, shape: shapeText, auto: reading.cancelled ? null : reading.text, cancelled: !!reading.cancelled, struck: reading.struck || 0,
      superseded: items.length - readItems.length });
    let value = reading.text ?? "check";
    let source = "paper";
    const r = ctx.corrections.reads.get(key);
    // 書き直し（取り消し線・続けて書いた宣言）と判定したときの、ほかの読み。取り消し線の判定は記号の横棒や重ね書きで誤りやすいので、直す候補に出す
    const alternatives = r !== undefined ? [] : this.rewriteAlternatives(items, readItems, reading, rotation);
    if (r !== undefined && r !== "none") { value = r; source = "corrected"; }
    else if (reading.cancelled) {
      this.ignoreCommand(key, items, reading, rotation, month, "取り消し線ですべて消した宣言（なかったことにした）", ["rewrite"], null, alternatives);
      return;
    } else {
      const prev = this.lateStrikeTarget(items, rotation);
      if (prev) {
        const lab = prev.read == null ? "—" : prev.read === "check" ? "チェック" : prev.read;
        const alts = alternatives.length ? alternatives : this.plainReadings(items, rotation);
        this.ignoreCommand(key, items, reading, rotation, month, `確定した宣言（${lab}）の後から引いた取り消し線`, ["lateStrike"], prev.key, alts);
        return;
      }
    }
    const rankAlts = Engine.rankAlternatives(reading);
    this.interpret({ value, key, source, items, reading, rotation, time, month, fallbackFrom,
      superseded: items.length - readItems.length,
      alternatives: contextText != null ? [...new Set([shapeText, ...alternatives])] : alternatives,
      contextFrom: contextText != null ? shapeText : null, rankAlternatives: rankAlts });
  }

  /** 今の位置で期待する宣言（直前のページの番号 +1・ノートの最大の番号 +1。記号つきのノートでは記号つきと数字だけの両方） */
  expectedDeclarations() {
    const st = this.state;
    if (st.openNote == null || !this.noteIndex.has(st.openNote) || this.isFrozen(st.openNote)) return [];
    const nb = this.notes[this.noteIndex.get(st.openNote)];
    const nums = nb.pages.map(p => (p.number != null ? parseInt(p.number, 10) : NaN)).filter(Number.isFinite);
    const loc = this.locate(st.current);
    const cur = loc && loc[0] === this.noteIndex.get(st.openNote) ? parseInt(nb.pages[loc[1]].number, 10) : NaN;
    const next = [...new Set([Number.isFinite(cur) ? cur + 1 : null, nums.length ? Math.max(...nums) + 1 : null].filter(x => x != null && x <= 9999))];
    const sym = nb.kind === "lettered" && nb.symbol ? nb.symbol : "";
    return next.flatMap(n => (sym ? [sym + n, String(n)] : [String(n)]));
  }

  /** 字ごとの上位の読みの中に期待する宣言があり、どの字も 1 位との距離の差が digitContextMargin 以内なら、その読み */
  contextChoice(reading) {
    const margin = this.ctx.settings.digitContextMargin;
    if (!(margin > 0) || reading.text == null || reading.cancelled || !reading.ranks?.length) return null;
    const ranks = reading.ranks;
    let best = null;
    for (const e of this.expectedDeclarations()) {
      if (e === reading.text) return null;
      const labels = [...e];
      if (labels.length !== ranks.length) continue;
      let cost = 0, ok = true;
      for (let g = 0; g < ranks.length && ok; g++) {
        const hit = ranks[g].find(([l]) => l === labels[g]);
        if (!hit || !(hit[1] <= ranks[g][0][1] + margin + 1e-9)) ok = false; else cost += hit[1];
      }
      if (ok && (!best || cost < best[1])) best = [e, cost];
    }
    return best ? best[0] : null;
  }

  /** 字ごとの 2 位の読みに替えた読み（直す候補。多くて 3 つ） */
  static rankAlternatives(reading) {
    const ranks = reading.ranks, text = reading.text;
    if (!ranks?.length || text == null) return [];
    const labels = [...text];
    if (labels.length !== ranks.length) return [];
    const out = [];
    ranks.forEach((r, g) => { for (const [l] of r.slice(0, 3)) if (l !== labels[g]) out.push([...labels.slice(0, g), l, ...labels.slice(g + 1)].join("")); });
    return [...new Set(out)].filter(isDeclaration).slice(0, 3);
  }

  /** 取り消し線を除かずに読んだもの（取り消し線と判定した画も字の一部として読む） */
  plainReadings(items, rotation) {
    if (!items.length) return [];
    const { recognizer, fingerprint } = this.ctx.digits.recognizerAt(items[0].id);
    const k = items.map(x => x.id).join(",") + "|" + rotation + "|" + fingerprint + "|plain";
    const cache = this.ctx.recognitionCache;
    let c = cache ? cache.map.get(k) : null;
    if (cache) cache.used.add(k);
    if (!c) {
      const pts = items.map(x => x.writerPoints(rotation, this.ctx.format));
      this.stats.recognized += 1;
      const r0 = recognizer.readPlain(pts, items.map(x => x.crossing), this.ctx.settings.digitMaxDistance);
      c = { text: r0.text, confidence: r0.confidence, isBar: r0.isBar, struck: 0, cancelled: false, isCheckMark: r0.isCheckMark };
      if (cache) { cache.map.set(k, c); cache.dirty = true; }
    }
    return c.text != null ? [c.text] : [];
  }

  /** 書き直しと判定した宣言の、ほかの読みの候補（重複なし。今の読みは除く） */
  rewriteAlternatives(items, readItems, reading, rotation) {
    const rewritten = readItems.length < items.length || reading.struck > 0 || reading.cancelled;
    if (!rewritten) return [];
    const out = [];
    if (readItems.length < items.length) { const all = this.recognize(items, rotation); if (all.text != null) out.push(all.text); }
    if (reading.struck > 0 || reading.cancelled) out.push(...this.plainReadings(readItems, rotation));
    if (readItems.length < items.length && (reading.struck > 0 || reading.cancelled)) out.push(...this.plainReadings(items, rotation));
    return [...new Set(out)].filter(t => t !== reading.text);
  }

  /** 宣言の書き順から決めた向き（記号と数字は書き手から見て左から右へ書くので、最初の画から最後の画へ進む向きが書き手の右）。
   *  最後に書いた回（5 秒以上の空きで区切る）だけを見る。画が 1 本だけ・進む向きがはっきりしないとき（チェック・1 文字の数字など）は null */
  static declarationDirection(items) {
    let s = 0;
    for (let i = 1; i < items.length; i++) if (items[i].start - items[i - 1].end >= 5000) s = i;
    const it = items.slice(s);
    if (it.length < 2) return null;
    const a = it[0].centroid, b = it[it.length - 1].centroid;
    const dx = b.x - a.x, dy = b.y - a.y, ax = Math.abs(dx), ay = Math.abs(dy);
    const box = new Box(); it.forEach(x => box.addBox(x.box));
    const along = Math.max(ax, ay), extent = ax >= ay ? box.width : box.height;
    if (!(along >= 2 && along >= 1.5 * Math.min(ax, ay) && along >= 0.35 * extent)) return null;
    return ax >= ay ? (dx > 0 ? 0 : 180) : (dy > 0 ? 90 : 270);
  }

  /** 1 つのコマンド入力の中で、新しい宣言が始まった位置から後の画 */
  static lastDeclaration(items, rotation, fmt) {
    if (items.length < 2) return items;
    const pts = items.map(x => x.writerPoints(rotation, fmt));
    const mn = a => (a.length ? Math.min(...a.map(p => p.x)) : 0), mx = a => (a.length ? Math.max(...a.map(p => p.x)) : 0);
    let start = 0, runMinX = mn(pts[0]), runMaxX = mx(pts[0]);
    for (let i = 1; i < items.length; i++) {
      const minX = mn(pts[i]), maxX = mx(pts[i]);
      const splittable = !items[i].crossing && !isStrikeCandidate(pts[i]);
      const gap = items[i].start - items[i - 1].end >= 30000;
      const restart = minX <= runMinX + 1.5 && runMaxX >= runMinX + 8;
      if (splittable && (gap || restart)) { start = i; runMinX = minX; runMaxX = maxX; }
      else { runMinX = Math.min(runMinX, minX); runMaxX = Math.max(runMaxX, maxX); }
    }
    return items.slice(start);
  }

  ignoreCommand(key, items, reading, rotation, month, remark, flags, cancels, alternatives = []) {
    const event = { key, kind: "ignored", source: "paper", strokes: items.map(x => x.id), recognized: reading.text,
      confidence: reading.confidence, rotation, remark, preview: this.preview(items, rotation) };
    if (cancels != null) event.cancels = cancels;
    if (alternatives.length) event.alternatives = alternatives;
    let target;
    const loc = this.locate(this.state.current);
    if (loc) target = loc[0];
    else if (this.state.openNote != null && this.noteIndex.has(this.state.openNote)) target = this.noteIndex.get(this.state.openNote);
    else target = this.check(key, month, "check");
    event.page = this.state.current;
    this.record(event, flags, target);
  }

  lateStrikeTarget(items, rotation) {
    const fmt = this.ctx.format;
    if (!items.length || items.some(x => x.crossing)) return null;
    const pts = items.map(x => x.writerPoints(rotation, fmt));
    if (!pts.every(isStrikeCandidate)) return null;
    const cur = this.state.current;
    const loc = this.locate(cur);
    if (cur == null || !loc) return null;
    const evs = this.notes[loc[0]].events;
    let prev = null;
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i];
      if (e.page === cur && e.source !== "virtual" && e.kind !== "ignored" && e.strokes.length) { prev = e; break; }
    }
    if (!prev) return null;
    const prevItems = prev.strokes.map(id => this.items.get(id)).filter(Boolean);
    if (!prevItems.length) return null;
    const prevPts = prevItems.map(x => x.writerPoints(rotation, fmt));
    const st = strikes(prevPts.concat(pts));
    for (let k = prevPts.length; k < prevPts.length + pts.length; k++) if (!st.lines.has(k)) return null;
    if (!(st.struck.size * 2 >= prevPts.length)) return null;
    return prev;
  }

  recognize(items, rotation) {
    const { recognizer, fingerprint } = this.ctx.digits.recognizerAt(items[0]?.id ?? "");
    const k = items.map(x => x.id).join(",") + "|" + rotation + "|" + fingerprint;
    const cache = this.ctx.recognitionCache;
    if (cache) { cache.used.add(k); const c = cache.map.get(k); if (c) return { ...c, distances: [] }; }
    const pts = items.map(x => x.writerPoints(rotation, this.ctx.format));
    this.stats.recognized += 1;
    const r = recognizer.read(pts, items.map(x => x.crossing), this.ctx.settings.digitMaxDistance);
    if (cache) { cache.map.set(k, { text: r.text, confidence: r.confidence, isBar: r.isBar, struck: r.struck, cancelled: r.cancelled, isCheckMark: r.isCheckMark, ranks: r.ranks }); cache.dirty = true; }
    return r;
  }

  preview(items, rotation) {
    if (!items.length) return null;
    const pts = items.map(x => x.writerPoints(rotation, this.ctx.format));
    const b = new Box();
    pts.forEach(s => s.forEach(p => b.add(p)));
    const span = Math.max(b.width, b.height, 0.5);
    const q = p => [rnd((p.x - b.minX) / span * 1000) / 1000, rnd((p.y - b.minY) / span * 1000) / 1000];
    return pts.map(st => {
      const step = Math.max(1, Math.trunc(st.length / 24));
      const out = [];
      for (let i = 0; i < st.length; i += step) out.push(q(st[i]));
      if (st.length && (st.length - 1) % step !== 0) out.push(q(st[st.length - 1]));
      return out;
    });
  }

  /** 宣言を解釈して編成を変える（§4.4.7・§4.5・§4.12.1） */
  interpret({ value, key, source, items, reading, rotation, time, month, fallbackFrom = null, superseded = 0, alternatives = [], contextFrom = null, rankAlternatives = [] }) {
    const st = this.state, ctx = this.ctx;
    const event = { key, kind: "check", source, strokes: items.map(x => x.id), read: value };
    if (reading) { if (reading.text != null) event.recognized = reading.text; event.confidence = reading.confidence; }
    if (rotation != null) { event.rotation = rotation; const pv = this.preview(items, rotation); if (pv) event.preview = pv; }
    const flags = [];
    if (source === "paper" && reading && reading.confidence < ctx.settings.digitMinConfidence) flags.push("lowConfidence");
    const parsed = splitDecl(value);
    if (source === "paper" && reading && reading.text != null && !flags.includes("lowConfidence")
      && (value === "01" || (parsed && parsed[0] != null) || (st.openNote != null && !this.isFrozen(st.openNote)))
      && items.some(item => {
        if (!item.crossing) return false;
        const b = Box.of(item.writerPoints(rotation ?? 0, ctx.format));
        return b.width >= 2 && b.height <= b.width * 0.35;
      })) {
      flags.push("lowConfidence"); flags.push("bar");
    }
    if (items.some(x => x.length > ctx.settings.longCommandStrokeCells)) flags.push("longStroke");
    // 書き直し（取り消し線で消した印を除いた・続けて書いた後の宣言だけを読んだ）と判定した。念のため要確認に出す
    if (source === "paper" && reading && (superseded > 0 || reading.struck > 0)) flags.push("rewrite");
    if (alternatives.length) event.alternatives = alternatives;
    if (source === "paper" && fallbackFrom != null) {
      if (!flags.includes("lowConfidence")) flags.push("lowConfidence");
      flags.push("rotationFallback");
      event.remark = `推定した向き（${fallbackFrom}°）では読めず、前のページの向き（${rotation ?? 0}°）で読んだ`;
    }
    if (contextFrom !== undefined && contextFrom !== null && source === "paper" && event.remark == null) {
      event.remark = `前後の番号から ${value} と読んだ（形だけでは ${contextFrom}）`;
    }
    if (source === "paper" && rankAlternatives.length) event.rankAlternatives = rankAlternatives;
    if (superseded > 0 && source === "paper" && event.remark == null) {
      event.remark = `本文を書かずに続けて書いた宣言なので、前の ${superseded} 画を除き、後の宣言だけを読んだ`;
    }

    const symbol = parsed ? parsed[0] : null;
    const digits = parsed ? parsed[1] : "";
    const stripped = digits.replace(/^0+/, "");
    const closeOnly = value === "close";
    const isStart = digits === "01";
    let effective = value;
    if (!closeOnly && value !== "check" && (!parsed || stripped === "")) {
      effective = "check";
      if (source === "paper" && symbol == null && digits !== "") event.remark = "「0」は閉じる命令ではない（チェックとして扱った。始めるときは 01）";
      else if (symbol != null) event.remark = "記号だけの宣言はない（チェックとして扱った）";
    }
    if (source === "paper" && symbol == null && effective !== "check" && !closeOnly && !isStart && digits.length === 1
      && reading && reading.confidence < ctx.settings.digitMinConfidence && st.openNote != null
      // 期待する番号（直前 +1 など）と同じなら、確信度が低くてもチェックにしない（番号として扱い、要確認には出す）
      && !(ctx.settings.digitContextMargin > 0 && this.expectedDeclarations().includes(value))) {
      const f = this.noteIndex.get(st.openNote);
      if (f !== undefined && this.notes[f].kind === "plain" && !this.isFrozen(st.openNote)) {
        effective = "check";
        flags.push("lowAsCheck");
        event.remark = `確信度の低い 1 桁の数字（${value}）はチェックとして扱った`;
      }
    }

    // 書き出し済み（凍結）の正式ノートの範囲
    if (st.openNote != null && this.isFrozen(st.openNote)) {
      const c = this.frozenClose(st.openNote);
      if (c != null && c < key) st.openNote = null;
      else if (c !== key && effective !== "check") {
        const m = this.check(key, month, "late");
        event.kind = "check";
        event.remark = "書き出し済みのノートの範囲に後から届いた宣言";
        flags.push("late");
        event.page = st.current;
        this.record(event, flags, m);
        return;
      } else if (c !== key && effective === "check") {
        const target = this.check(key, month, "check");
        event.kind = "check";
        event.page = st.current;
        this.record(event, flags, target);
        return;
      }
    }

    let target;
    const openIdx = st.openNote != null ? this.noteIndex.get(st.openNote) : undefined;
    if (closeOnly) {
      if (openIdx !== undefined && (this.isFrozen(st.openNote) || hasContent(this.notes[openIdx]))) {
        this.closeCurrentPage();
        this.closeNote(openIdx, key, "閉じる");
        st.nextReason = "note";
        st.justDeclared = false;
        event.kind = "noteClose";
        target = openIdx;
      } else if (openIdx !== undefined) {
        event.kind = "ignored";
        event.remark = "ページのないノートを閉じる宣言は無効";
        flags.push("ignored");
        target = openIdx;
      } else {
        event.kind = "ignored";
        event.remark = "閉じるノートがない";
        const loc = this.locate(st.current);
        target = loc ? loc[0] : this.check(key, month, "check");
      }
    } else if (effective === "check") {
      if (openIdx !== undefined) {
        if (this.isFrozen(st.openNote) || hasContent(this.notes[openIdx])) { this.closeCurrentPage(); this.closeNote(openIdx, key, "チェック"); }
        else st.openNote = null;
      }
      target = this.check(key, month, "check");
      event.kind = "check";
      if (source === "paper" && symbol == null && stripped !== "" && event.remark == null) event.remark = "なんでもノートでは「01」以外の数字を読まない";
    } else if (symbol != null) {
      let binderId = st.symbolBinder.get(symbol);
      if (binderId == null) {
        binderId = "b-" + key;
        st.symbolBinder.set(symbol, binderId);
        flags.push("newBinder");
        event.remark = `新しいバインダ ${symbol} を作った`;
      }
      if (digits.startsWith("0") && !isStart) flags.push("leadingZero");
      const ln = st.latestNote.get(binderId);
      const latest = ln != null ? this.noteIndex.get(ln) : undefined;
      if (isStart) {
        if (latest !== undefined && st.openNote === this.notes[latest].id && !hasContent(this.notes[latest])) {
          this.declareNumber("1", latest, key);
          event.kind = "number";
          event.remark = "空のノートだったため、新しいノートは作らず 1 ページ目にした";
          target = latest;
        } else {
          this.leaveOpenNote(key, `${symbol}01`);
          target = this.openLetteredNote(binderId, symbol, key, "1");
          event.kind = "noteOpen";
        }
      } else if (latest !== undefined) {
        if (st.openNote !== this.notes[latest].id) this.leaveOpenNote(key, `${symbol}${stripped}`);
        st.openNote = this.notes[latest].id;
        const maxNumber = Math.max(0, ...this.notes[latest].pages.map(p => (p.number != null ? parseInt(p.number, 10) : NaN)).filter(Number.isFinite));
        const n = parseInt(stripped, 10);
        if (Number.isFinite(n) && n > maxNumber + 1) flags.push("pageJump");
        this.declareNumber(stripped, latest, key);
        event.kind = "number";
        target = latest;
      } else {
        this.leaveOpenNote(key, `${symbol}${stripped}`);
        target = this.openLetteredNote(binderId, symbol, key, stripped);
        event.kind = "noteOpen";
        flags.push("noOpening");
        event.remark = `${symbol}01 なしで始まった`;
      }
    } else if (isStart) {
      if (openIdx !== undefined && this.notes[openIdx].kind === "plain" && !this.isFrozen(st.openNote) && !hasContent(this.notes[openIdx])) {
        this.declareNumber("1", openIdx, key);
        event.kind = "number";
        event.remark = "空の正式ノートだったため、新しいノートは作らず 1 ページ目にした";
        target = openIdx;
      } else {
        this.leaveOpenNote(key, "宣言 01");
        target = this.openPlainNote(key, "1");
        event.kind = "noteOpen";
      }
    } else if (openIdx !== undefined) {
      const maxNumber = Math.max(0, ...this.notes[openIdx].pages.map(p => (p.number != null ? parseInt(p.number, 10) : NaN)).filter(Number.isFinite));
      const n = parseInt(stripped, 10);
      if (Number.isFinite(n) && n > maxNumber + 1) flags.push("pageJump");
      this.declareNumber(stripped, openIdx, key);
      event.kind = "number";
      target = openIdx;
    } else {
      target = this.check(key, month, "check");
      event.kind = "check";
      if (source === "paper") event.remark = "なんでもノートでは「01」以外の数字を読まない";
    }
    if (reading && reading.struck > 0 && event.remark == null) event.remark = "取り消し線で消した印を除いて読んだ";
    event.page = st.current;
    this.record(event, flags, target);
  }

  leaveOpenNote(key, reason) {
    this.closeCurrentPage();
    const st = this.state;
    if (st.openNote != null && this.noteIndex.has(st.openNote)) {
      const f = this.noteIndex.get(st.openNote);
      if (this.isFrozen(st.openNote) || hasContent(this.notes[f])) this.closeNote(f, key, reason);
      else st.openNote = null;
    }
  }

  record(event, flags, n) {
    if (flags.length) event.flags = flags;
    // 字ごとの 2 位の読みは、要確認に出る宣言にだけ残す（manifest を太らせない）
    if (event.rankAlternatives) {
      if (flags.length) { const a = [...new Set([...(event.alternatives || []), ...event.rankAlternatives])].filter(x => x !== event.read); if (a.length) event.alternatives = a; }
      delete event.rankAlternatives;
    }
    if (event.page == null) delete event.page;
    this.notes[n].events.push(event);
    this.stats.events += 1;
  }

  applyPinnedEvent(key) {
    const st = this.state;
    const nbId = this.ctx.pins.eventKeys.get(key);
    const fz = nbId != null ? this.ctx.pins.frozen.get(nbId) : null;
    const ev = fz?.note.events.find(e => e.key === key);
    if (!ev) return;
    switch (ev.kind) {
      case "noteOpen":
        if (st.openNote != null && st.openNote !== nbId && !this.isFrozen(st.openNote) && this.noteIndex.has(st.openNote)) {
          this.closeCurrentPage();
          this.closeNote(this.noteIndex.get(st.openNote), key, "書き出し済みノートの開始");
        }
        this.dropTransient();
        st.openNote = nbId; st.current = ev.page ?? null; st.summary = null; st.justDeclared = true;
        break;
      case "noteClose":
        if (st.openNote === nbId) st.openNote = null;
        this.dropTransient();
        st.current = null; st.summary = null; st.nextReason = "note"; st.justDeclared = false;
        break;
      case "number": case "split":
        this.dropTransient();
        st.current = ev.page ?? null; st.summary = null; st.justDeclared = true;
        break;
      default: break;
    }
  }

  // ---- ノート・ページの操作 ----

  uniquePageId(base) {
    let id = base, k = 2;
    while (this.locate(id) || this.ctx.pins.pinnedPages.has(id)) { id = `${base}-${k}`; k += 1; }
    return id;
  }

  dropTransient() {
    const loc = this.locate(this.state.current);
    if (loc && isTransient(this.notes[loc[0]].pages[loc[1]])) {
      const id = this.notes[loc[0]].pages[loc[1]].id;
      this.notes[loc[0]].pages.splice(loc[1], 1);
      this.pageNote.delete(id);
      this.touched.delete(id);
      this.summaries.delete(id);
    }
  }

  createPage(n, reason, number, key) {
    const st = this.state, pins = this.ctx.pins;
    this.dropTransient();
    const base = "p-" + key;
    if (pins.pinnedPages.has(base) && pins.pageNoteId.get(base) === this.notes[n].id) {
      st.current = base; st.summary = null; st.nextReason = null;
      return base;
    }
    const id = this.uniquePageId(base);
    this.notes[n].pages.push(newPage(id, key, reason, number));
    this.pageNote.set(id, n);
    st.current = id;
    const summary = new PageSummary(this.ctx.format);
    st.summary = summary;
    this.summaries.set(id, summary);
    this.touched.add(id);
    st.nextReason = null;
    return id;
  }

  closeCurrentPage() { this.dropTransient(); this.state.current = null; this.state.summary = null; }

  closeNote(n, key, reason) {
    const id = this.notes[n].id;
    if (!this.isFrozen(id) && this.notes[n].kind === "plain") { this.notes[n].closed = key; this.notes[n].closedReason = reason; }
    if (this.state.openNote === id) this.state.openNote = null;
  }

  nextPlainTitle() {
    const formal = this.notes.filter(n => n.kind === "plain").sort((a, b) => cmp(a.opened, b.opened));
    const last = formal.length ? formal[formal.length - 1].title : null;
    if (last == null) return "ノート 1";
    const digits = (last.match(/\p{N}+$/u) || [""])[0];
    const existing = new Set(this.notes.map(n => n.title));
    let candidate;
    const k0 = /^[0-9]+$/.test(digits) ? parseInt(digits, 10) : NaN;
    if (digits !== "" && Number.isFinite(k0)) {
      const base = last.slice(0, last.length - digits.length);
      let k = k0 + 1;
      candidate = base + k;
      while (existing.has(candidate)) { k += 1; candidate = base + k; }
    } else {
      let k = 2;
      candidate = `${last} ${k}`;
      while (existing.has(candidate)) { k += 1; candidate = `${last} ${k}`; }
    }
    return candidate;
  }

  openPlainNote(key, firstNumber) {
    this.closeCurrentPage();
    firstNumber = this.renumbered(firstNumber, key);
    const id = "n-" + key;
    const title = this.ctx.corrections.titles.get(id) ?? this.nextPlainTitle();
    this.notes.push(newNote(id, title, "plain", PLAIN_BINDER, key));
    const n = this.notes.length - 1;
    this.noteIndex.set(id, n);
    this.state.openNote = id;
    this.createPage(n, "note", firstNumber, key);
    this.state.justDeclared = true;
    return n;
  }

  openLetteredNote(binder, symbol, key, firstNumber) {
    this.closeCurrentPage();
    firstNumber = this.renumbered(firstNumber, key);
    const id = "n-" + key;
    let n;
    if (this.noteIndex.has(id)) {
      // 送付済みのページから戻したノート（全体の作り直しで withPinnedPages が先に作る）。同じノートを開き直す
      n = this.noteIndex.get(id);
    } else {
      this.notes.push(newNote(id, this.ctx.corrections.titles.get(id) ?? symbol, "lettered", binder, key, { symbol }));
      n = this.notes.length - 1;
      this.noteIndex.set(id, n);
    }
    this.state.openNote = id;
    this.state.latestNote.set(binder, id);
    this.createPage(n, "note", firstNumber, key);
    this.state.justDeclared = true;
    return n;
  }

  miscIndex(month, key) {
    const id = "misc-" + month;
    if (this.noteIndex.has(id)) return this.noteIndex.get(id);
    this.notes.push(newNote(id, this.ctx.corrections.titles.get(id) ?? `なんでもノート ${month}`, "misc", MISC_BINDER, key, { yearMonth: month }));
    this.noteIndex.set(id, this.notes.length - 1);
    return this.notes.length - 1;
  }

  check(key, month, reason) {
    const m = this.miscIndex(month, key);
    this.createPage(m, reason, null, key);
    this.state.justDeclared = true;
    return m;
  }

  applySplit(key, month, order = 0) {
    const st = this.state;
    let n, reason = "manual";
    // 分けたページは、分けるもとのページと同じノートに置く（開いているノートと違うことがある）
    const from = st.current, loc = this.locate(from);
    if (loc && !this.isFrozen(this.notes[loc[0]].id) && !this.ctx.pins.isPinnedPage(from)) n = loc[0];
    else if (st.openNote != null && this.noteIndex.has(st.openNote) && !this.isFrozen(st.openNote)) n = this.noteIndex.get(st.openNote);
    else {
      if (st.openNote != null && this.isFrozen(st.openNote)) reason = "late";
      n = this.miscIndex(month, key);
    }
    const id = this.createPage(n, reason, null, key);
    if (from != null && id !== from) this.splitOrigin.set(id, { from, order });
    st.justDeclared = true;
    const e = { key, kind: "split", source: "virtual", strokes: [] };
    if (st.current != null) e.page = st.current;
    this.notes[n].events.push(e);
    this.stats.events += 1;
  }

  // 訂正 pageOf + number を宣言の Stroke に付けたもの: その宣言を、書いた番号ではなく訂正の番号として扱う
  // （読み違えた番号の付け替え。宣言の読みの訂正 read と違い、数字の見本には学習しない）
  renumbered(number, key) {
    const r = this.ctx.corrections.numbers.get(key);
    return r != null && number != null ? r : number;
  }

  declareNumber(number0, f, key) {
    const st = this.state;
    const pages = this.notes[f].pages;
    const number = this.renumbered(number0, key);
    let existing = null;
    for (let i = pages.length - 1; i >= 0; i--) if (pages[i].number === number) { existing = pages[i]; break; }
    if (existing && number !== number0) this.ctx.corrections.invalid.push(`pageOf ${key}: 番号 ${number} は同じノートの前のページにあるため、そのページに続けました`);
    const loc = this.locate(st.current);
    if (existing) {
      if (existing.id !== st.current) this.switchTo(existing.id);
    } else if (loc && loc[0] === f && isTransient(this.notes[loc[0]].pages[loc[1]])) {
      const p = this.notes[loc[0]].pages[loc[1]];
      p.number = number; p.numberKey = key;
      p.reason = p.reason === "note" ? "note" : "number";
      this.touched.add(p.id);
    } else {
      this.createPage(f, "number", number, key);
    }
    st.justDeclared = true;
  }

  switchTo(pageId) {
    const st = this.state;
    this.dropTransient();
    st.current = pageId;
    if (this.summaries.has(pageId)) st.summary = this.summaries.get(pageId);
    else {
      const loc = this.locate(pageId);
      if (loc) {
        const sum = new PageSummary(this.ctx.format);
        for (const id of this.notes[loc[0]].pages[loc[1]].strokes) { const s = this.items.get(id); if (s) sum.add(s); }
        this.summaries.set(pageId, sum);
        st.summary = sum;
      }
    }
    this.touched.add(pageId);
  }

  // ---- 描画 Stroke ----

  destination(month, key) {
    const st = this.state;
    if (st.openNote != null && this.noteIndex.has(st.openNote) && !this.isFrozen(st.openNote)) return this.noteIndex.get(st.openNote);
    return this.miscIndex(month, key);
  }

  placeDrawing(s, joinHere, previousSeenEnd) {
    const st = this.state, ctx = this.ctx, pins = ctx.pins;
    if (st.openNote != null && this.isFrozen(st.openNote)) { const c = this.frozenClose(st.openNote); if (c != null && c <= s.id) st.openNote = null; }

    const pinned = pins.strokePage.get(s.id);
    if (pinned != null) {
      if (st.current !== pinned) this.dropTransient();
      st.current = pinned;
      st.summary = null;
      const nb = pins.pageNoteId.get(pinned);
      if (nb != null && this.isFrozen(nb)) { const c = this.frozenClose(nb); if (!(c != null && c <= s.id)) st.openNote = nb; }
      st.justDeclared = false;
      st.nextReason = null;
      this.updateLast(s);
      return;
    }

    const gap = st.lastEnd !== null ? s.start - st.lastEnd : null;
    if (st.openNote != null && !this.isFrozen(st.openNote) && this.noteIndex.has(st.openNote) && !st.justDeclared
      && previousSeenEnd !== null && (s.start - previousSeenEnd) > ctx.settings.noteGapHours * 3600000) {
      const f = this.noteIndex.get(st.openNote);
      const loc = this.locate(st.current);
      if (loc && loc[0] === f) this.closeCurrentPage();
      this.closeNote(f, s.id, "分冊閾値 T を超える間隔");
      st.nextReason = "time";
      st.justDeclared = false;
    }

    const curLoc = this.locate(st.current);
    const currentNb = curLoc ? this.notes[curLoc[0]].id : null;
    if (st.openNote != null && this.isFrozen(st.openNote) && (currentNb == null || this.isFrozen(currentNb))) {
      if (curLoc && this.notes[curLoc[0]].pages[curLoc[1]].reason === "late") { /* 続ける */ }
      else this.createPage(this.miscIndex(this.monthOf(s.id), s.id), "late", null, s.id);
      this.append(s);
      return;
    }

    let newReason = null, inheritNumber = null;
    if (curLoc) {
      const [cn, ci] = curLoc;
      const nb = this.notes[cn];
      const page = nb.pages[ci];
      if (pins.isPinnedPage(page.id)) {
        if (this.isFrozen(nb.id)) newReason = st.nextReason ?? "note";
        else {
          newReason = "afterSent";
          if (nb.kind !== "misc" && st.openNote === nb.id) inheritNumber = page.number ?? null;
        }
      } else if (nb.kind === "plain" && nb.closed != null) {
        newReason = st.nextReason ?? "note";
      } else if (st.justDeclared || joinHere) {
        // 境界の直後、または訂正 join: 推定せずカレントページへ
      } else if (gap !== null && gap >= this.minGapMs) {
        const windowStrokes = this.forward(true, 10);
        const summary = st.summary ?? this.summaries.get(page.id) ?? new PageSummary(ctx.format);
        const est = summary.evidence.estimate();
        const rotation = est ? est[0] : st.lastOrientation;
        const prev = st.lastPoint ? { x: st.lastPoint[0], y: st.lastPoint[1] } : null;
        const marks = page.overlaps || [];
        if (nb.kind !== "misc" && (marks.length ? marks[marks.length - 1] : "") < st.epochStart
          && LayoutEstimator.likelyAnotherSheet(summary, windowStrokes, prev, rotation, ctx.format)) {
          page.overlaps = marks.concat([s.id]);
          this.touched.add(page.id);
        }
      }
    } else {
      newReason = st.nextReason ?? (this.notes.some(hasContent) ? "estimation" : "initial");
    }
    if (newReason != null) {
      const dest = this.destination(this.monthOf(s.id), s.id);
      this.createPage(dest, newReason, inheritNumber, s.id);
    }
    this.append(s);
  }

  append(s) {
    const st = this.state, ctx = this.ctx;
    const loc = this.locate(st.current);
    if (!loc) return;
    const p = this.notes[loc[0]].pages[loc[1]];
    if (p.strokes.length && p.strokes[0] < st.epochStart && p.addedFrom == null && !ctx.pins.isPinnedPage(p.id)) p.addedFrom = s.id;
    p.strokes.push(s.id);
    if (p.paper == null && s.stroke.page) p.paper = { ...s.stroke.page };
    // Swift では PageSummary は値型。ほかのページの要約を書き換えないように写してから足す
    const summary = (st.summary ?? this.summaries.get(p.id) ?? new PageSummary(ctx.format)).clone();
    summary.add(s);
    st.summary = summary;
    this.summaries.set(p.id, summary);
    this.touched.add(p.id);
    const number = ctx.corrections.numbers.get(s.id);
    // 訂正 pageOf + number。宣言で付いた番号（読み違いなど）も置き換える。同じノートの別のページが持つ番号は付けず、警告に出す
    if (number != null && !ctx.pins.isPinnedPage(p.id) && p.number !== number) {
      if (this.notes[loc[0]].pages.some(x => x !== p && x.number === number)) {
        ctx.corrections.invalid.push(`pageOf ${s.id}: 番号 ${number} は同じノートの別のページにあります（先にそのページの番号を変えてください）`);
      } else {
        p.number = number; p.numberKey = s.id;
      }
    }
    st.justDeclared = false;
    st.nextReason = null;
    this.updateLast(s);
  }

  updateLast(s) {
    const st = this.state;
    st.lastEnd = s.end;
    const l = s.last;
    if (l) st.lastPoint = [l.x, l.y];
    const est = st.summary ? st.summary.evidence.estimate() : null;
    if (est) st.lastOrientation = est[0];
  }

  persistedNotes() {
    const out = [];
    for (const nb of this.notes) {
      const n = { ...nb, pages: nb.pages.filter(p => !isTransient(p)) };
      if (n.kind === "misc") {
        const first = minStr(n.pages.map(p => p.created));
        if (first === undefined) continue;
        n.opened = first;
      }
      out.push(n);
    }
    return out;
  }
}

/** Stroke と訂正の宣言を、キーの順に並べた Step の列（StepBuffer） */
function buildSteps(strokes, virtuals) {
  const steps = [];
  let si = 0, vi = 0;
  while (si < strokes.length || vi < virtuals.length) {
    const s = si < strokes.length ? strokes[si] : null;
    const v = vi < virtuals.length ? virtuals[vi] : null;
    const key = s && v ? (s.id < v.key ? s.id : v.key) : s ? s.id : v.key;
    const vs = [];
    while (vi < virtuals.length && virtuals[vi].key === key) vs.push(virtuals[vi++]);
    let stroke = null;
    if (s && s.id === key) { stroke = s; si += 1; }
    steps.push({ key, virtuals: vs, stroke, hasWrite: vs.some(x => x.kind === "write" || x.kind === "rebind") });
  }
  return steps;
}

// ---------- 編成と出力（PenLibrary.swift の organize・writeOutput・pendingItems） ----------

function withPinnedPages(notes, pins) {
  const out = notes;
  for (const r of pins.sent || []) {
    let n = out.findIndex(x => x.id === r.note);
    if (n < 0) {
      const isMisc = r.note.startsWith("misc-");
      const ym = isMisc ? r.note.slice(5) : null;
      const opened = minStr(r.pages.map(p => p.created)) ?? "";
      out.push(newNote(r.note, isMisc ? `なんでもノート ${ym ?? ""}` : (r.title ?? r.note), r.kind ?? "misc", r.binder ?? MISC_BINDER, opened,
        { ...(r.symbol ? { symbol: r.symbol } : {}), ...(ym ? { yearMonth: ym } : {}) }));
      n = out.length - 1;
    }
    for (const s of r.pages) if (!out[n].pages.some(p => p.id === s.id)) out[n].pages.push(clone(s));
    out[n].pages.sort((a, b) => cmp(a.created, b.created));
    const first = out[n].pages[0]?.created;
    if (first !== undefined && first < out[n].opened) out[n].opened = first;
  }
  return out;
}

function sanitize(name) {
  const cleaned = [...name].map(c => ("/\\:?*\"<>|#&'".includes(c) ? "_" : c)).join("");
  const trimmed = cleaned.replace(/^[ \t]+|[ \t]+$/g, "");
  return trimmed === "" ? "ノート" : trimmed;
}

function fileStem(page, tz) {
  const ms = StrokeKey.ms(page.created) ?? 0;
  let stem = `${dayStamp(ms, tz)}_${page.paper ? page.paper.book : "x"}-p${page.paper ? page.paper.page : "x"}`;
  if (page.number != null) stem += `_page-${page.number}`;
  const h = new StableHasher();
  h.string(page.id);
  return stem + "_" + h.short;
}

const fmt2 = v => (v ?? 0).toFixed(2);

function pendingItems(nb, corrections) {
  if (nb.exported) return [];
  const out = [];
  const P = (key, kind, page, anchor, reason, value) => {
    const o = { key, kind, reason };
    if (page != null) o.page = page;
    if (anchor != null) o.anchor = anchor;
    if (value != null) o.value = value;
    const e = anchor != null ? nb.events.find(x => x.key === anchor) : null;
    if (e?.alternatives?.length) o.alternatives = e.alternatives;
    out.push(o);
  };
  for (const e of nb.events) {
    const flags = new Set(e.flags || []);
    const label = e.read == null ? "—" : e.read === "check" ? "チェック" : e.read;
    if (flags.has("lowConfidence")) {
      const why = flags.has("lowAsCheck") ? `確信度 ${fmt2(e.confidence)}。チェックとして扱った。ページ番号なら読みを訂正`
        : flags.has("bar") ? "枠を跨ぐ横棒を含む。チェックではないか"
        : flags.has("rotationFallback") ? "推定した向きでは読めず、前のページの向きで読んだ"
        : `確信度 ${fmt2(e.confidence)}`;
      P("cmd:" + e.key, "lowConfidence", e.page, e.key, `数字の読み取りに自信がない（${label}、${why}）`, e.read);
    }
    if (flags.has("longStroke")) P("long:" + e.key, "longStroke", e.page, e.key, `長い線が信号ゾーンに触れてコマンドになった可能性（${label}）`, e.read);
    if (flags.has("late")) P("late:" + e.key, "late", e.page, e.key, "書き出し済みのノートの範囲に後から届いた宣言", e.read);
    if (flags.has("lateStrike")) P("strike:" + e.key, "lateStrike", e.page, e.key, e.remark ?? "確定した宣言の後から引いた取り消し線", e.cancels);
    // 書き直しの判定は、ほかの要確認が出ていない宣言にだけ出す（読みを直す操作は同じなので重ねない）
    if (flags.has("rewrite") && !["lowConfidence", "longStroke", "newBinder", "noOpening", "pageJump", "leadingZero", "ignored", "late"].some(f => flags.has(f))) {
      const what = e.kind === "ignored" ? "取り消し線ですべて消した（なかったことにした）" : `取り消し線や続けて書いた分を除いて ${label} と読んだ`;
      P("rewrite:" + e.key, "rewrite", e.page, e.key, `書き直しと判定した宣言（${what}）。記号・数字の読み違いでないか`, e.read ?? null);
    }
    if (flags.has("newBinder")) {
      const sym = e.read ? (splitDecl(e.read)?.[0] ?? "") : "";
      P("binder:" + e.key, "newBinder", e.page, e.key, `新しいバインダ ${sym} を作った（記号の読み違いでないか）`, e.read);
    }
    if (flags.has("noOpening") || flags.has("pageJump") || flags.has("leadingZero")) {
      const why = flags.has("noOpening") ? "01 なしでノートが始まった" : flags.has("pageJump") ? "ページ番号が飛んだ" : "0 で始まる番号（01 以外）";
      P("number:" + e.key, "pageNumber", e.page, e.key, `${why}（${label}）`, e.read);
    }
    if (flags.has("ignored")) P("ignored:" + e.key, "ignoredCommand", e.page, e.key, e.remark ?? "無効な宣言", e.read);
  }
  for (const s of nb.pages) {
    if (s.excluded === true) continue;
    for (const p of s.overlaps || []) P("overlap:" + p, "overlap", s.id, p, "既存の筆記に重ねて書いている（別の紙ではないか。ページ番号の書き忘れ）", null);
    if (s.orientationBy === "auto?" && (s.orientation !== 0 || s.strokes.length >= 30))
      P("orient:" + s.id, "orientation", s.id, s.strokes[0], `紙の向きの判定が曖昧（仮に ${s.orientation}°）`, String(s.orientation));
    if (s.suspectMerged != null) P("merge:" + s.id, "suspectMerged", s.id, s.suspectMerged, "複数枚が 1 枚にまとまっている疑い", null);
    if (s.reason === "late") P("late:" + s.id, "late", s.id, s.strokes[0], "書き出し済みのノートの範囲に後から届いた筆記（別のページにした）", null);
  }
  return out.filter(x => !corrections.oks.has(x.key));
}

/**
 * 入力から編成を作る（全体の作り直し）。
 * input: { raws: [raw バッチの JSON], corrections, pins, settings, templates（digit-templates.json の JSON）, timeZone }
 * 戻り値: { notes: [{ path, manifest }], invalid, stats }
 */
function organize(input) {
  const t0 = Date.now();
  const settings = loadSettings(input.settings);
  const format = A4_LANDSCAPE;   // 書式は組み込みの A4 横向きだけ（config/paper-formats.json は未対応）
  const timeZone = input.timeZone || input.raws.find(r => r.timeZone)?.timeZone || "Asia/Tokyo";
  const corrections = new CorrectionIndex(input.corrections);
  const pinsFile = input.pins || { frozen: [], sent: [] };
  const pins = new PinIndex(pinsFile);
  const digits = new DigitBank(input.templates?.templates || [], settings.digitMaxDistance);

  // raw を ID 順に（同じ ID は 1 つに）。論文の紙の線はノートに入れない
  const all = new Map();
  for (const r of input.raws) for (const s of r.strokes || []) if (!all.has(s.id)) all.set(s.id, new StrokeItem(s, format));
  const ids = [...all.keys()].sort();
  const stream = ids.map(id => all.get(id)).filter(s => !(s.stroke.page && PEN_BOOKS.has(s.stroke.page.book)));

  const ctx = { settings, format, corrections, pins, timeZone, digits, recognitionCache: input.recognitionCache || null };
  const base = withPinnedPages([], pinsFile).concat((pinsFile.frozen || []).map(f => clone(f.note)));
  const engine = new Engine(base, ctx, all);
  engine.run(buildSteps(stream, corrections.virtuals));
  const notes = engine.persistedNotes();
  notes.sort((a, b) => cmp(a.opened, b.opened) || cmp(a.id, b.id));

  const outNotes = writeOutput(notes, engine, ctx, pinsFile, all);
  return {
    notes: outNotes,
    items: all,
    timeZone,
    format,
    settings,
    symbolBinders: Object.fromEntries(engine.state.symbolBinder),
    invalid: corrections.invalid,
    pendingCommand: engine.state.pendingCommand.length > 0,
    openNote: engine.state.openNote,
    stats: { ...engine.stats, strokes: stream.length, ms: Date.now() - t0 },
    readLog: engine.readLog,
  };
}

function writeOutput(input, engine, ctx, pinsFile, items) {
  const { corrections, pins, format, settings, timeZone } = ctx;
  const anchors = new Set([...corrections.orientations.keys(), ...corrections.excludedPages]);
  corrections.orders.forEach(([a, b]) => { anchors.add(a); anchors.add(b); });
  corrections.moves.forEach(([a]) => anchors.add(a));
  corrections.merges.forEach(([a, b]) => { anchors.add(a); anchors.add(b); });
  const anchorPage = new Map();
  for (const a of anchors) {
    outer: for (const nb of input) for (const s of nb.pages) if (s.strokes.includes(a)) { anchorPage.set(a, s.id); break outer; }
  }
  const orientationFix = new Map();
  for (const [a, o] of corrections.orientations) if (anchorPage.has(a)) orientationFix.set(anchorPage.get(a), o);
  const excluded = new Set([...corrections.excludedPages].map(a => anchorPage.get(a)).filter(Boolean));

  const indexInBinder = new Map(), binderCounts = new Map();
  for (const nb of [...input].sort((a, b) => cmp(a.opened, b.opened) || cmp(a.id, b.id))) {
    if (nb.kind !== "lettered") continue;
    binderCounts.set(nb.binder, (binderCounts.get(nb.binder) || 0) + 1);
    indexInBinder.set(nb.id, binderCounts.get(nb.binder));
  }

  const outNotes = [];
  for (const nbIn of input) {
    let nb = clone(nbIn);
    const frozen = pins.frozen.get(nb.id);
    if (frozen) { nb = clone(frozen.note); nb.exported = { exportedAt: frozen.exportedAt, file: frozen.file }; }
    if (nb.kind === "lettered") {
      const bt = corrections.titles.get(nb.binder) ?? nb.symbol ?? "バインダ";
      nb.binderTitle = bt;
      nb.title = `${bt} ${indexInBinder.get(nb.id) ?? 1}`;
    } else nb.binderTitle = nb.kind === "plain" ? PLAIN_BINDER_TITLE : MISC_BINDER_TITLE;
    if (corrections.titles.has(nb.id) && !frozen) nb.title = corrections.titles.get(nb.id);
    nb.notice = NOTICE;
    if (corrections.excludedNotes.has(nb.id)) nb.excluded = true; else delete nb.excluded;
    if (pins.sentByNote.has(nb.id)) nb.sentPages = pins.sentByNote.get(nb.id).length; else delete nb.sentPages;

    const pages = [];
    for (const s of nb.pages) {
      if (frozen) s.frozen = true; else delete s.frozen;
      if (!frozen && pins.pinnedPages.has(s.id)) s.sent = true; else delete s.sent;
      if (excluded.has(s.id)) s.excluded = true; else delete s.excluded;
      if (orientationFix.has(s.id)) { s.orientation = orientationFix.get(s.id); s.orientationBy = "corrected"; }
      else if (frozen || pins.pinnedPages.has(s.id)) s.orientationBy = s.orientationBy === "corrected" ? "pinned" : (s.orientationBy ?? "pinned");
      else {
        let sum = engine.touched.has(s.id) ? engine.summaries.get(s.id) : null;
        if (!sum) { sum = new PageSummary(format); for (const id of s.strokes) { const it = items.get(id); if (it) sum.add(it); } }
        const est = sum.evidence.estimate();
        s.orientation = est ? est[0] : 0;
        s.orientationBy = est && est[1] ? "auto" : "auto?";
      }
      delete s.suspectMerged;
      s.file = fileStem(s, timeZone);
      pages.push(s);
    }
    pages.sort((a, b) => cmp(a.created, b.created));
    for (const [a, b] of corrections.orders) {
      const sa = anchorPage.get(a), sb = anchorPage.get(b);
      if (!sa || !sb || sa === sb) continue;
      const ia = pages.findIndex(p => p.id === sa);
      if (ia < 0 || !pages.some(p => p.id === sb)) continue;
      const [moving] = pages.splice(ia, 1);
      const ib = pages.findIndex(p => p.id === sb);
      pages.splice(ib + 1, 0, moving);
    }
    nb.pages = pages;
    outNotes.push(nb);
  }

  // 訂正 pageOf + into: その Stroke を含むページを、into の Stroke を含むページに合わせる（筆記は時刻順に並べ直す）。
  // 紙の区切り（宣言・分割）はそのままで、出来上がったページどうしを合わせる。送付・書き出し済みのページは変えない
  const mergedInto = new Map();
  const finalPage = pid => { while (mergedInto.has(pid)) pid = mergedInto.get(pid); return pid; };
  const findOut = pid => { for (const n of outNotes) { const k = n.pages.findIndex(p => p.id === pid); if (k >= 0) return [n, k]; } return null; };
  for (const [a, b] of corrections.merges) {
    const pa = anchorPage.get(a) && finalPage(anchorPage.get(a)), pb = anchorPage.get(b) && finalPage(anchorPage.get(b));
    if (!pa || !pb || pa === pb) continue;
    const fa = findOut(pa), fb = findOut(pb);
    if (!fa || !fb) continue;
    const [na, ka] = fa, [nb2, kb] = fb, A = na.pages[ka], B = nb2.pages[kb];
    if (A.frozen || A.sent || B.frozen || B.sent) { corrections.invalid.push(`pageOf ${a}: 送付・書き出し済みのページは合わせられません`); continue; }
    B.strokes = [...new Set([...B.strokes, ...A.strokes])].sort();
    if (B.number == null && A.number != null) { B.number = A.number; B.numberKey = A.numberKey; }
    if (B.paper == null && A.paper != null) B.paper = A.paper;
    if (!orientationFix.has(B.id)) {
      const sum = new PageSummary(format); for (const id of B.strokes) { const it = items.get(id); if (it) sum.add(it); }
      const est = sum.evidence.estimate(); B.orientation = est ? est[0] : 0; B.orientationBy = est && est[1] ? "auto" : "auto?";
    }
    B.file = fileStem(B, timeZone);
    na.pages.splice(ka, 1);
    mergedInto.set(A.id, B.id);
  }

  // 訂正 split で分けたページは、分ける前に付けた「別のノートへ移す」についていく（移した先で分けたのに、もとのノートに戻らないように）
  const splitChildren = new Map();
  for (const [id, o] of engine.splitOrigin) {
    if (!splitChildren.has(o.from)) splitChildren.set(o.from, []);
    splitChildren.get(o.from).push([id, o.order]);
  }
  const followers = (pid, order) => {
    const out = [];
    for (const [id, o] of splitChildren.get(pid) || []) if (o > order && !mergedInto.has(id)) out.push(id, ...followers(id, order));
    return out;
  };
  for (const [a, target, order] of corrections.moves) {
    const pid = anchorPage.get(a) && finalPage(anchorPage.get(a));
    if (!pid) continue;
    const from = outNotes.findIndex(n => n.pages.some(p => p.id === pid));
    const to = outNotes.findIndex(n => n.id === target);
    if (from < 0 || to < 0 || from === to || outNotes[from].exported || outNotes[to].exported) continue;
    for (const id of [pid, ...followers(pid, order)]) {
      const k = outNotes[from].pages.findIndex(p => p.id === id);
      if (k < 0 || (id !== pid && (outNotes[from].pages[k].frozen || outNotes[from].pages[k].sent))) continue;
      const [page] = outNotes[from].pages.splice(k, 1);
      outNotes[to].pages.push(page);
    }
  }

  // フォルダ（<バインダ名>/<ノート名>）
  const binderFolderName = new Map(), usedBinderNames = new Set();
  const RESERVED = new Set(["raw", "config", "reports", "cache", "documents", "conflicts"]);
  for (const nb of outNotes) {
    if (binderFolderName.has(nb.binder)) continue;
    const desired = sanitize(nb.binderTitle ?? "バインダ");
    let name = desired, k = 2;
    while (usedBinderNames.has(name) || RESERVED.has(name)) { name = `${desired} (${k})`; k += 1; }
    usedBinderNames.add(name);
    binderFolderName.set(nb.binder, name);
  }
  const usedPaths = new Set();
  const result = [];
  for (const nb of outNotes) {
    const b = binderFolderName.get(nb.binder);
    const desired = sanitize(nb.title);
    let name = desired, k = 2;
    while (usedPaths.has(b + "/" + name)) { name = `${desired} (${k})`; k += 1; }
    usedPaths.add(b + "/" + name);

    // なんでもノートの「結合の疑い」の点検
    if (nb.kind === "misc") {
      for (const s of nb.pages) {
        if (s.frozen || s.sent || s.excluded || !s.strokes.length) continue;
        const m = LayoutEstimator.suspectMerged(s.strokes.map(id => items.get(id)).filter(Boolean), s.orientation, format,
          Math.max(settings.layoutMinGapSeconds, 5));
        if (m != null) s.suspectMerged = m;
      }
    }
    nb.pending = pendingItems(nb, corrections);
    result.push({ path: b + "/" + name, manifest: nb });
  }
  return result;
}

// ---------- 書き出し・送付・固定（PenLibrary.swift の pendingExports・markSent・exportPlain） ----------

/** Swift の JSONEncoder（.iso8601）と同じ日時の書き方（秒まで、UTC） */
const isoDate = d => new Date(Math.floor(+d / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
const livePages = nb => nb.pages.filter(p => p.excluded !== true && p.strokes.length > 0);

/**
 * 書き出し・送付待ち。kind: plainClosed（閉じた正式ノート）/ miscFirst / miscDiff（月別なんでもノート）/ binderFirst / binderDiff（通常のバインダ）
 * notes: organize の結果の manifest の配列
 */
function pendingExports(notes, openNote, now, timeZone) {
  const thisMonth = monthOf(+now, timeZone);
  const out = [];
  const binders = new Map();
  for (const nb of notes) {
    if (nb.excluded === true) continue;
    const live = livePages(nb);
    if (nb.kind === "plain") {
      if (nb.closed != null && !nb.exported && live.length) out.push({ targetId: nb.id, title: nb.title, kind: "plainClosed", pageCount: live.length });
    } else if (nb.kind === "misc") {
      const unsent = live.filter(p => p.sent !== true);
      if (!unsent.length) continue;
      if ((nb.sentPages ?? 0) === 0) {
        if (!(nb.yearMonth && nb.yearMonth < thisMonth)) continue;
        out.push({ targetId: nb.id, title: nb.title, kind: "miscFirst", pageCount: unsent.length });
      } else out.push({ targetId: nb.id, title: nb.title, kind: "miscDiff", pageCount: unsent.length });
    } else {
      if (!binders.has(nb.binder)) binders.set(nb.binder, []);
      binders.get(nb.binder).push(nb);
    }
  }
  for (const [binder, members] of [...binders].sort((a, b) => cmp(a[0], b[0]))) {
    if (openNote != null && members.some(m => m.id === openNote)) continue;
    const live = members.flatMap(livePages);
    const unsent = live.filter(p => p.sent !== true);
    if (!unsent.length) continue;
    out.push({ targetId: binder, title: members[0].binderTitle ?? binder, kind: live.length > unsent.length ? "binderDiff" : "binderFirst", pageCount: unsent.length });
  }
  return out;
}

/**
 * 送るもの: ノートとページの組、ファイル名の元、題名。id はノート ID かバインダ ID。
 * 戻り値 { stem, title, groups: [{ note, pages }], binder: bool } または null（送るページがない）
 */
function sendingSet(notes, id) {
  const members = notes.filter(n => n.binder === id && n.kind === "lettered");
  if (members.length) {
    const live = members.flatMap(livePages);
    const unsent = live.filter(p => p.sent !== true);
    if (!unsent.length) return null;
    const sent = live.length - unsent.length;
    const title = sanitize(members[0].binderTitle ?? "バインダ");
    const stem = sent === 0 ? title : `${title}_追加_${sent + 1}-${sent + unsent.length}`;
    const ids = new Set(unsent.map(p => p.id));
    const groups = [...members].sort((a, b) => cmp(a.opened, b.opened)).filter(n => n.excluded !== true)
      .map(nb => ({ note: nb, pages: nb.pages.filter(p => ids.has(p.id)) })).filter(g => g.pages.length);
    return { stem, title: stem, groups, binder: true, binderTitle: members[0].binderTitle };
  }
  const nb = notes.find(n => n.id === id);
  if (!nb) return null;
  if (nb.kind === "plain") {
    const live = livePages(nb);
    return live.length ? { stem: sanitize(nb.title), title: nb.title, groups: [{ note: nb, pages: live }], binder: false } : null;
  }
  const unsent = livePages(nb).filter(p => p.sent !== true);
  if (!unsent.length) return null;
  const sent = nb.sentPages ?? 0;
  const stem = sent === 0 ? sanitize(nb.title) : `${sanitize(nb.title)}_追加_${sent + 1}-${sent + unsent.length}`;
  return { stem, title: stem, groups: [{ note: nb, pages: unsent }], binder: false };
}

/** 送付済みにする（なんでもノート・通常のバインダ）。新しい pins.json を返す（変わらなければ null） */
function markSent(notes, pinsFile, id, now) {
  let targets = notes.filter(n => n.binder === id && n.kind === "lettered");
  if (!targets.length) targets = notes.filter(n => n.id === id);
  const pins = clone(pinsFile || {}) || {};
  pins.frozen = pins.frozen || []; pins.sent = pins.sent || [];
  if (pins.notice === undefined) pins.notice = "アプリが管理するファイルです。書き出し・送付済みの内容を固定するために使います。";
  if (pins.version === undefined) pins.version = 1;
  let changed = false;
  for (const nb of targets) {
    const unsent = nb.pages.filter(p => p.excluded !== true && p.strokes.length && p.sent !== true);
    if (!unsent.length) continue;
    const rec = { note: nb.id, sentAt: isoDate(now), pages: clone(unsent), kind: nb.kind, binder: nb.binder };
    if (nb.symbol != null) rec.symbol = nb.symbol;
    if (nb.kind !== "misc") rec.title = nb.title;
    pins.sent.push(rec);
    changed = true;
  }
  return changed ? pins : null;
}

/** 閉じた正式ノートを書き出し済み（凍結）にする。新しい pins.json と、書き出す PDF の名前を返す */
function exportPlain(notes, pinsFile, id, now) {
  const nb = notes.find(n => n.id === id);
  if (!nb || nb.kind !== "plain" || nb.closed == null) throw new Error("閉じた正式ノートだけを書き出せます");
  if (nb.exported) return null;
  const pins = clone(pinsFile || {}) || {};
  pins.frozen = pins.frozen || []; pins.sent = pins.sent || [];
  if (pins.notice === undefined) pins.notice = "アプリが管理するファイルです。書き出し・送付済みの内容を固定するために使います。";
  if (pins.version === undefined) pins.version = 1;
  const name = sanitize(nb.title) + ".pdf";
  const snapshot = clone(nb);
  snapshot.pending = [];
  pins.frozen.push({ exportedAt: isoDate(now), file: name, note: snapshot });
  return { pins, file: name };
}

// ---------- 数字の見本の学習（DigitLearning.swift） ----------

const MAX_LEARNED_PER_DIGIT = 20;
const isLearnable = read => { const p = splitDecl(read); return !!p && p[1] !== ""; };

/**
 * 正解の分かったコマンドの筆跡を、数字・記号・チェックの見本に加える。
 * fresh: 新しく加える訂正。notes: 訂正を加える前の編成（organize の結果の manifest）。
 * 戻り値 { templates（新しい digit-templates.json の templates）, added, skipped }
 */
function learnDigits(fresh, notes, items, templatesFile, format = A4_LANDSCAPE) {
  const events = notes.flatMap(n => n.events);
  const pending = notes.flatMap(n => n.pending || []);
  const findEvent = a => events.find(e => e.key === a || e.strokes[0] === a);
  const labeled = [];
  let skippedRewrite = 0;
  for (const c of fresh) {
    if (c.command != null && c.read != null && (isLearnable(c.read) || c.read === "check")) {
      const e = findEvent(c.command);
      // 書き直し（取り消し線・続けて書いた宣言）の筆跡は、どの画が字なのかわからないので見本にしない
      if (e && (e.flags || []).some(f => f === "rewrite" || f === "lateStrike")) { skippedRewrite += 1; continue; }
      if (e && e.strokes.length) labeled.push([e, c.read]);
    } else if (c.ok != null) {
      const item = pending.find(q => q.key === c.ok);
      if (item && item.kind === "lowConfidence" && item.anchor != null) {
        const e = findEvent(item.anchor);
        if (e && e.read != null && isLearnable(e.read)) labeled.push([e, e.kind === "check" ? "check" : e.read]);
      }
    }
  }
  const templates = clone(templatesFile?.templates || []);
  const result = { templates, added: 0, skipped: skippedRewrite };
  if (!labeled.length) return result;
  const known = new Set(templates.map(t => t.source).filter(x => x != null));
  const learnedCount = new Map();
  for (const t of templates) if (t.source != null) learnedCount.set(t.label, (learnedCount.get(t.label) || 0) + 1);
  for (const [event, read] of labeled) {
    const ordered = event.strokes.map(id => items.get(id)).filter(Boolean);
    const digitsOnly = ordered.filter(x => !(x.crossing && Math.min(x.box.width, x.box.height) < 0.6 && Math.max(x.box.width, x.box.height) > 2));
    let pts = digitsOnly.map(x => x.writerPoints(event.rotation ?? 0, format));
    const st = strikes(pts);
    if (st.lines.size) { const all = strikeAll(st); pts = pts.filter((_, i) => !all.has(i)); }
    const toArr = s => s.map(p => [p.x, p.y]);
    if (read === "check") {
      const source = `${event.key}#check`;
      if (known.has(source) || !pts.length) continue;
      if ((learnedCount.get(CHECK_LABEL) || 0) >= MAX_LEARNED_PER_DIGIT) continue;
      templates.push({ from: event.key, label: CHECK_LABEL, source, strokes: pts.map(toArr), userSample: true });
      learnedCount.set(CHECK_LABEL, (learnedCount.get(CHECK_LABEL) || 0) + 1);
      known.add(source);
      result.added += 1;
      continue;
    }
    const groups = segmentIndices(pts);
    const labels = [...read];
    if (groups.length !== labels.length || !groups.length) { result.skipped += 1; continue; }
    groups.forEach((g, i) => {
      const source = `${event.key}#${i}`;
      if (known.has(source)) return;
      const label = labels[i];
      if ((learnedCount.get(label) || 0) >= MAX_LEARNED_PER_DIGIT) return;
      templates.push({ from: event.key, label, source, strokes: g.map(k => toArr(pts[k])), userSample: true });
      learnedCount.set(label, (learnedCount.get(label) || 0) + 1);
      known.add(source);
      result.added += 1;
    });
  }
  return result;
}

/** 以前に「check」と訂正した宣言のうち、まだ見本にしていないもの（learnPastCheckCorrections） */
function pastCheckCorrections(correctionsFile, templatesFile) {
  const checks = (correctionsFile?.items || []).filter(c => c.command != null && c.read === "check");
  const templates = templatesFile?.templates || [];
  const known = new Set(templates.map(t => t.source).filter(x => x != null));
  const learned = templates.filter(t => t.source != null && t.label === CHECK_LABEL).length;
  if (learned >= MAX_LEARNED_PER_DIGIT) return [];
  return checks.filter(c => !known.has(`${c.command}#check`));
}

// ---------- レポート（Report.swift の JSON） ----------

const stampFormatters = new Map();
function reportStamp(now, tz) {
  let f = stampFormatters.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }); stampFormatters.set(tz, f); }
  const p = Object.fromEntries(f.formatToParts(now).map(x => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;
}

/**
 * 整理し直しのレポート（reports/<yyyyMMdd-HHmmss>-更新.json）。前の manifest（今の main）と比べた変化を記録する。
 * 宣言は、前の manifest になかったもの・変わったものだけを載せる（ブラウザは毎回全体を作り直すため）。
 */
/** キーの順によらない JSON。数値は 12 桁に丸める（Swift と JS で最後の桁が違うことがあるため） */
const canonJSON = v => JSON.stringify(v, (k, x) => (typeof x === "number" ? +x.toPrecision(12)
  : x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().filter(y => x[y] != null).map(y => [y, x[y]])) : x));

// ---------- 宣言の筆跡の書き出し（commands/<取り込み>.json） ----------
// 暗号化したライブラリでも、宣言の欄の筆跡だけは平文で置く（暗号を解かずに、宣言の読みの精度や不具合を調べられるように）。
// 取り込み（raw/<名前>.json）1 つにつき 1 ファイル。宣言の最初の画が入っている取り込みに置く。
// 中身は、宣言ごとの画の点・時刻・向き、エンジンの読み、訂正の結果（今の読みと、その宣言を指す訂正の項目）。
// 本文の筆跡・ノートの名前・訂正のメモは入れない。同じ入力からは同じ中身になる（変わったものだけ書く）。
const COMMANDS_FORMAT = "penarchive-commands";
const COMMAND_FIELDS = ["command", "read", "ok", "before", "time", "write", "split", "join", "pageOf", "orientation", "number"];
const COMMAND_EVENT_FIELDS = ["kind", "rotation", "recognized", "confidence", "read", "source", "flags", "alternatives", "cancels"];
/**
 * notes: 編成した manifest の配列。strokes: 画の ID → 生データの画。rawOf: 画の ID → 取り込みの名前。corrections: 訂正の項目。
 * 返り値: [{ name, path, json }]（name は取り込みの名前、json は書き出す文字列）
 */
function commandFiles({ notes, strokes, rawOf, corrections = [], format = A4_LANDSCAPE }) {
  const events = new Map();
  for (const m of notes) for (const e of m.events || []) if (e.source !== "virtual" && e.strokes?.length && !events.has(e.key)) events.set(e.key, e);
  const byRaw = new Map();
  for (const e of [...events.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
    const name = rawOf.get(e.strokes[0]);
    if (name == null) continue;
    const refs = corrections.filter(c => c && typeof c === "object" && Object.values(c).some(v => v === e.key || (typeof v === "string" && v.includes(e.key))))
      .map(c => Object.fromEntries(COMMAND_FIELDS.filter(k => c[k] !== undefined).map(k => [k, c[k]])));
    const out = { key: e.key, time: new Date(+e.key.split("-")[0]).toISOString() };
    for (const k of COMMAND_EVENT_FIELDS) if (e[k] !== undefined) out[k] = e[k];
    if (refs.length) out.corrections = refs;
    out.strokes = e.strokes.map(id => strokes.get(id)).filter(Boolean).map(s => ({ id: s.id, x: s.x, y: s.y, dt: s.dt, f: s.f }));
    if (!byRaw.has(name)) byRaw.set(name, []);
    byRaw.get(name).push(out);
  }
  return [...byRaw.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, commands]) => ({ name, path: `commands/${name}.json`,
    // 点の配列が長いので、宣言 1 つを 1 行にする（差分も宣言ごとに見える）
    json: JSON.stringify({ format: COMMANDS_FORMAT, version: 1, raw: `raw/${name}.json`, signalZone: format.signalZone }).slice(0, -1)
      + ',"commands":[\n' + commands.map(c => JSON.stringify(c)).join(",\n") + "\n]}\n" }));
}

function buildReport(previousNotes, result, now, warnings = []) {
  const prevPages = new Map(), prevEvents = new Map();
  for (const nb of previousNotes) { for (const p of nb.pages || []) prevPages.set(p.id, p); for (const e of nb.events || []) prevEvents.set(e.key, canonJSON(e)); }
  const newIds = new Set();
  let newPages = 0, changedPages = 0;
  for (const { manifest: nb } of result.notes) for (const p of nb.pages) {
    newIds.add(p.id);
    const q = prevPages.get(p.id);
    if (!q) newPages += 1;
    else if ((q.strokes || []).length !== p.strokes.length || q.number !== p.number) changedPages += 1;
  }
  let removedPages = 0;
  for (const id of prevPages.keys()) if (!newIds.has(id)) removedPages += 1;
  const events = result.notes.flatMap(n => n.manifest.events).filter(e => prevEvents.get(e.key) !== canonJSON(e));
  const exports = pendingExports(result.notes.map(n => n.manifest), result.openNote, now, result.timeZone);
  const id = reportStamp(now, result.timeZone) + "-更新";
  return {
    id,
    json: {
      id, createdAt: isoDate(now), replayedFrom: "", newPages, changedPages, removedPages, events,
      pending: result.notes.flatMap(n => n.manifest.pending),
      warnings: [...result.invalid, ...warnings, ...(result.pendingCommand ? ["確定していないコマンド入力があります（次の筆記で確定します）。"] : [])],
      awaitingExport: exports.map(x => x.title),
    },
  };
}

/** Swift の JSONEncoder（prettyPrinted + sortedKeys）と同じ書き方。manifest・訂正・固定などのファイルに使う */
function appleJSON(v, ind = "") {
  const n = ind + "  ";
  if (Array.isArray(v)) return v.length ? "[\n" + v.map(x => n + appleJSON(x, n)).join(",\n") + "\n" + ind + "]" : "[\n\n" + ind + "]";
  if (v && typeof v === "object") {
    const ks = Object.keys(v).filter(k => v[k] !== undefined && v[k] !== null).sort();
    return ks.length ? "{\n" + ks.map(k => n + JSON.stringify(k).replace(/\//g, "\\/") + " : " + appleJSON(v[k], n)).join(",\n") + "\n" + ind + "}" : "{\n\n" + ind + "}";
  }
  if (typeof v === "string") return JSON.stringify(v).replace(/\//g, "\\/");
  return JSON.stringify(v);
}

/**
 * 今の manifest（[{path, manifest}]、version 3 のもの）と organize の結果を比べ、違いを文の配列で返す
 */
function compareNotes(currentList, result) {
  const current = new Map(currentList.map(c => [c.manifest.id, c]));
  const diffs = [];
  const trim = s => (s === undefined ? "（なし）" : s.length > 160 ? s.slice(0, 160) + "…" : s);
  const canon = v => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(y => [y, x[y]])) : x));
  const cmpValue = (where, a, b) => {
    const ja = canon(a), jb = canon(b);
    if (ja === jb) return;
    if (typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-9) return;
    diffs.push(`${where}: 今 ${trim(ja)} / JS ${trim(jb)}`);
  };
  for (const { path: p, manifest: js } of result.notes) {
    const cur = current.get(js.id);
    if (!cur) { diffs.push(`ノート ${js.id}（${p}）: JS にだけある`); continue; }
    if (cur.path.normalize("NFC") !== p.normalize("NFC")) diffs.push(`ノート ${js.id}: フォルダ 今 ${cur.path} / JS ${p}`);
    const m = cur.manifest;
    for (const k of new Set([...Object.keys(m), ...Object.keys(js)])) {
      if (k === "pages" || k === "events" || k === "pending") continue;
      cmpValue(`${p} .${k}`, m[k], js[k]);
    }
    const ids = a => a.map(x => x.id).join(",");
    if (ids(m.pages) !== ids(js.pages)) diffs.push(`${p} ページの並び: 今 ${ids(m.pages)} / JS ${ids(js.pages)}`);
    for (const pg of js.pages) {
      const q = m.pages.find(x => x.id === pg.id);
      if (q) for (const k of new Set([...Object.keys(q), ...Object.keys(pg)])) cmpValue(`${p} ${pg.id} .${k}`, q[k], pg[k]);
    }
    const ek = a => a.map(e => e.key).join(",");
    if (ek(m.events) !== ek(js.events)) diffs.push(`${p} 宣言の並び: 今 ${ek(m.events)} / JS ${ek(js.events)}`);
    for (const e of js.events) {
      const q = m.events.find(x => x.key === e.key);
      if (q) for (const k of new Set([...Object.keys(q), ...Object.keys(e)])) cmpValue(`${p} 宣言 ${e.key} .${k}`, q[k], e[k]);
    }
    cmpValue(`${p} pending`, m.pending, js.pending);
  }
  for (const [id, c] of current) if (!result.notes.some(n => n.manifest.id === id)) diffs.push(`ノート ${id}（${c.path}）: 今だけにある`);
  return diffs;
}

const api = { commandFiles, COMMANDS_FORMAT, segmentIndices, organize, compareNotes, canonJSON, pendingExports, sendingSet, markSent, exportPlain, learnDigits, pastCheckCorrections, buildReport, appleJSON, isoDate, sanitize, Rotation, PEN_BOOKS, SYMBOLS, splitDecl, isDeclaration, loadSettings, DEFAULT_SETTINGS, StrokeKey, StableHasher, StrokeItem, DigitRecognizer, OrientationEvidence, PageSummary, monthOf, fileStem, A4_LANDSCAPE };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
