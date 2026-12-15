// PenArchive: ペン（Neo smartpen M1+）の本体に保存された筆跡を Web Bluetooth で取り込む。
//
// iPad アプリの PenSession.swift（オフライン受信）と RawStore.ingest（生データへの追加）を移したもの。
// 通信の手順は、アプリが使っている NeoLab の SDK（PenArchive.swiftpm/PenSDK の PenCommParser・RequestStruct・
// ResponseStruct）に合わせてある。
//
// 安全のための決まり:
// - Web Bluetooth のないブラウザ（iPad の Safari など）では何も表示しない。失敗してもページの他の機能には触らない。
// - 転送は「残す」指定で頼む。ペンから消すのは、取り込んだあと（「取り込んだらペンから消す」が入のとき）と
//   「ペンを空にする」を押したときだけ。どちらも、GitHub から読み直してそのノートの画がすべて保存されていると
//   確かめてから、そのノートだけを消す（確かめられない画が 1 画でもあれば残す）。消している間は「書かないで」と出す。
// - 書き込むのは raw/<YYYYMMDD>-<連番>.json（アプリと同じ形式）と、それに合わせた manifest・レポート・宣言の筆跡（commands/）だけ。
//   すでにある Stroke（同じ ID、またはリアルタイムとオフラインで二重に届いたもの）は加えないので、何度取り込んでも壊れない。
// - PIN は、誤りの残りが少ないときは送らない（誤りが続くとペンが初期化され、データが消えるため）。
// - 受け取った筆跡は、保存が済むまでこのブラウザ（localStorage）に控えておき、保存に失敗してもやり直せる。
//
// ブラウザ（<script src>）でも Node（require。通信以外の部分の試験用）でも読める。
(function (root) {
"use strict";

// ---------- 通信の定数（Global.swift・CMD.swift） ----------
// 16 bit の UUID も 128 bit の文字列で書く（iOS の Bluefy などは数値の UUID を受け付けないことがある）
const full16 = h => `0000${h}-0000-1000-8000-00805f9b34fb`;
const SERVICE_16 = full16("19f1"), NOTIFY_16 = full16("2ba1"), WRITE_16 = full16("2ba0");
const SERVICE_128 = "4f99f138-9d53-5bfa-9e50-b147491afe68";
const NOTIFY_128 = "64cd86b1-2256-5aeb-9f04-2caf6c60ae57";
const WRITE_128 = "8bc8cc7d-88ca-56b0-af9a-9bf514d0d61a";
const STX = 0xc0, ETX = 0xc1, DLE = 0x7d;
const CMD = {
  VERSION_INFO: 0x01, COMPARE_PWD: 0x02, PEN_STATE: 0x04,
  REQ1_OFFLINE_NOTE_LIST: 0x21, REQ1_OFFLINE_DATA: 0x23, REQ2_OFFLINE_DATA: 0x24,
  EVENT_BATT_ALARM: 0x61, EVENT_POWER_OFF: 0x62,
  RES_VERSION_INFO: 0x81, RES_COMPARE_PWD: 0x82, RES_PEN_STATE: 0x84,
  RES1_OFFLINE_NOTE_LIST: 0xa1, RES1_OFFLINE_DATA_INFO: 0xa3, RES2_OFFLINE_DATA: 0xa4,
  REQ_DEL_OFFLINE_DATA_NOTE: 0x25, RES_DEL_OFFLINE_DATA_NOTE: 0xa5,
  SET_PEN_STATE: 0x05, RES_SET_PEN_STATE: 0x85, SET_NOTE_LIST: 0x11, RES_SET_NOTE_LIST: 0x91,
};

// ---------- バイト列 ----------
const u16 = (d, i) => d[i] | (d[i + 1] << 8);
const u32 = (d, i) => (d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24)) >>> 0;
/** 8 バイトの符号なし整数（ミリ秒の時刻。2^53 を超えないので Number でよい） */
const u64 = (d, i) => u32(d, i) + u32(d, i + 4) * 4294967296;
const le16 = v => [v & 0xff, (v >> 8) & 0xff];
const le32 = v => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const str = (d, a, b) => new TextDecoder().decode(Uint8Array.from(d.slice(a, b)).filter(c => c !== 0));
function fixed(s, n) { const u = new TextEncoder().encode(s), o = new Array(n).fill(0); for (let i = 0; i < n && i < u.length; i++) o[i] = u[i]; return o; }

/** 送る 1 パケット（makeWholePacket: STX + 中身（STX・ETX・DLE は DLE と XOR 0x20 に置き換え）+ ETX） */
function frame(bytes) {
  const out = [STX];
  for (const b of bytes) { if (b === STX || b === ETX || b === DLE) out.push(DLE, b ^ 0x20); else out.push(b); }
  out.push(ETX);
  return Uint8Array.from(out);
}
/** 届いたバイト列をパケットに分ける（parsePen2Data） */
class Deframer {
  constructor() { this.buf = []; this.esc = false; this.open = false; }
  push(bytes) {
    const out = [];
    for (const b of bytes) {
      if (b === STX) { this.buf = []; this.esc = false; this.open = true; }
      else if (b === ETX) { if (this.open) out.push(this.buf); this.buf = []; this.esc = false; this.open = false; }
      else if (b === DLE) this.esc = true;
      else if (this.esc) { this.buf.push(b ^ 0x20); this.esc = false; }
      else this.buf.push(b);
    }
    return out;
  }
}

// ---------- 要求（RequestStruct.swift） ----------
const req = {
  version: () => [CMD.VERSION_INFO, ...le16(42), ...new Array(16).fill(0), ...le16(0x1211), ...fixed("1.0", 16), ...fixed("2.18", 8)],
  setting: () => [CMD.PEN_STATE, 0, 0],
  password: pin => [CMD.COMPARE_PWD, ...le16(16), ...fixed(pin, 16)],
  noteList: () => [CMD.REQ1_OFFLINE_NOTE_LIST, ...le16(4), 0xff, 0xff, 0xff, 0xff],
  // transOption 2 = NextAndReserve（転送後もペンに残す）。圧縮あり。ページの指定なし（ノート全体）
  offlineData: (section, owner, note) => [CMD.REQ1_OFFLINE_DATA, ...le16(14), 2, 1, ...le32(((section << 24) | owner) >>> 0), ...le32(note), ...le32(0)],
  // OfflineDataAck: error 0 = 成功・1 = 失敗、transOp 1 = 続ける・0 = 止める
  // DeleteOfflineDataNote: sectionOwner・ノートの数・ノート番号の並び
  deleteNotes: (section, owner, notes) => [CMD.REQ_DEL_OFFLINE_DATA_NOTE, ...le16(5 + 4 * notes.length), ...le32(((section << 24) | owner) >>> 0), notes.length, ...notes.flatMap(n => le32(n))],
  ack: (packetId, ok, cont) => [CMD.RES2_OFFLINE_DATA, ok ? 0 : 1, ...le16(3), ...le16(packetId), cont ? 1 : 0],
};

// ---------- 応答（ResponseStruct.swift） ----------
function parseVersion(d) {
  if (d.length < 64) return null;
  return { deviceName: str(d, 0, 16), firmware: str(d, 16, 32), protocol: str(d, 32, 40), subName: str(d, 40, 56), mac: str(d, 58, 64) };
}
function parseSetting(d) {
  if (d.length < 64) return null;
  const b = d[20] & 0x7f;
  return { lock: d[0] === 1, maxRetry: d[1], retry: d[2], maxPressure: u16(d, 13), memoryUsed: d[15],
    autoPowerOff: u16(d, 11), beep: d[18], charging: (d[20] >> 7) === 1, battery: b > 100 ? Math.max(0, b - 128) : b, offlineSave: d[21] === 1, offlineRaw: d[21], localName: str(d, 25, 41) };
}
function parseNoteList(d) {
  const notes = [];
  if (d.length < 2) return notes;
  const n = u16(d, 0);
  for (let i = 0, p = 2; i < n && p + 8 <= d.length; i++, p += 8) {
    const so = u32(d, p);
    notes.push({ section: so >>> 24, owner: so & 0x00ffffff, note: u32(d, p + 4) });
  }
  return notes;
}
const OFFLINE_HEADER = 18, OFFLINE_STROKE = 27, OFFLINE_DOT = 16;
function parseOfflineHeader(d) {
  return { packetId: u16(d, 0), isZip: d[2], sizeBeforeZip: u16(d, 3), sizeAfterZip: u16(d, 5), position: d[7],
    section: d[11], owner: u32(d, 8) & 0x00ffffff, note: u32(d, 12), strokes: u16(d, 16) };
}
/**
 * 展開したオフラインの中身を、アプリの CapturedStroke と同じ形にする
 * （parseSDK2OfflinePenData と PenSession.convert）。座標はセル、筆圧は 0–1、時刻はペン時計のミリ秒。
 */
function parseOfflineStrokes(d, h, maxForce) {
  const out = [];
  let pos = 0;
  for (let k = 0; k < h.strokes; k++) {
    if (pos + OFFLINE_STROKE > d.length) break;
    const pageId = u32(d, pos), downTime = u64(d, pos + 4), dotCount = u16(d, pos + 25);
    pos += OFFLINE_STROKE;
    const canRead = Math.floor((d.length - pos) / OFFLINE_DOT);
    const c = { page: { section: h.section, owner: h.owner, book: h.note, page: pageId }, x: [], y: [], force: [], time: [] };
    let t = downTime;
    for (let j = 0; j < dotCount; j++) {
      if (pos + OFFLINE_DOT > d.length) break;
      let sum = 0; for (let i = 0; i < 15; i++) sum += d[pos + i];
      if ((sum & 0xff) === d[pos + 15]) {
        // Dot(_:_:): force = 生の値 / 最大筆圧（Float）。x = 整数部 + 小数部 × 0.01
        t += d[pos];
        c.x.push(u16(d, pos + 3) + d[pos + 7] * 0.01);
        c.y.push(u16(d, pos + 5) + d[pos + 8] * 0.01);
        c.force.push(Math.fround(Math.fround(u16(d, pos + 1)) / Math.fround(maxForce)));
        c.time.push(t);
      }
      pos += OFFLINE_DOT;
    }
    if (c.x.length) out.push(c);
    if (canRead < dotCount) break;
  }
  return out;
}

// ---------- 生データへの追加（RawStore.swift の ingest。アプリと同じ ID・同じ重複の判定） ----------
const PEN_BOOK_PLAIN = 551, PEN_BOOK_DELTA = [1730, 19, 50, 1, 2, 7, 15];
function penBook(subset) { let b = PEN_BOOK_PLAIN; for (let i = 0; i < 7; i++) if ((subset >> i) & 1) b ^= PEN_BOOK_DELTA[i]; return b; }
const TEST_SHEET_BOOK = penBook(15);
const timeKey = ms => String(Math.max(0, ms)).padStart(13, "0");
const keyMs = k => { const v = parseInt(String(k).slice(0, 13), 10); return Number.isFinite(v) ? v : 0; };
/** Swift の Double.rounded()（0.5 は 0 から遠いほうへ） */
const rnd = v => (v < 0 ? -Math.round(-v) : Math.round(v));

/** 実行ごとに変わらないハッシュ（Geometry.swift の StableHasher。FNV-1a 64bit を 2 系統） */
class StableHasher {
  constructor() { this.a = 0xcbf29ce484222325n; this.b = 0x84222325cbf29ce4n; }
  byte(v) { const M = 0xffffffffffffffffn, P = 0x100000001b3n; this.a = ((this.a ^ BigInt(v)) * P) & M; this.b = ((this.b ^ BigInt(v ^ 0x5a)) * P) & M; }
  int64(v) { let x = BigInt.asUintN(64, BigInt(v)); for (let i = 0; i < 8; i++) { this.byte(Number(x & 0xffn)); x >>= 8n; } }
  get short() { return ((this.a ^ (this.b >> 7n)) & 0xffffffffn).toString(16).padStart(8, "0"); }
}

const onTestSheet = c => !!c.page && c.page.book === TEST_SHEET_BOOK && c.page.page >= 58;
const misread = c => c.x.concat(c.y).some(v => !Number.isFinite(v) || v < -1 || v > 129);
const plausible = (t, nowMs) => t >= 1577836800000 && t <= nowMs + 86400000;

function makeStroke(c, effectiveStart = null) {
  const n = Math.min(c.x.length, c.y.length, c.time.length);
  const t0 = n > 0 ? c.time[0] : 0;
  const dt = []; let prev = t0;
  for (let i = 0; i < n; i++) { dt.push(Math.max(0, Math.min(2147483647, c.time[i] - prev))); prev = Math.max(prev, c.time[i]); }
  const x = [], y = [], f = [];
  for (let i = 0; i < n; i++) {
    x.push(rnd(c.x[i] * 100)); y.push(rnd(c.y[i] * 100));
    f.push(rnd(Math.max(0, i < c.force.length ? c.force[i] : 0.5) * 1000));
  }
  const h = new StableHasher();
  if (c.page) { h.int64(c.page.section); h.int64(c.page.owner); h.int64(c.page.book); h.int64(c.page.page); } else h.int64(-1);
  h.int64(t0);
  for (let i = 0; i < n; i++) { h.int64(dt[i]); h.int64(x[i]); h.int64(y[i]); }
  const s = { dt, f, id: timeKey(effectiveStart ?? t0) + "-" + h.short };
  if (c.page) s.page = { book: c.page.book, owner: c.page.owner, page: c.page.page, section: c.page.section };
  return Object.assign(s, { t0, x, y });
}
const samePage = (a, b) => (!a && !b) || (!!a && !!b && a.section === b.section && a.owner === b.owner && a.book === b.book && a.page === b.page);
function nearDuplicate(a, b) {
  if (!samePage(a.page, b.page) || Math.abs(a.t0 - b.t0) > 60 || !a.x.length || !b.x.length) return false;
  const tol = Math.max(2, Math.trunc(Math.max(a.x.length, b.x.length) * 0.2));
  if (Math.abs(a.x.length - b.x.length) > tol) return false;
  const close = (i, j) => Math.abs(a.x[i] - b.x[j]) <= 15 && Math.abs(a.y[i] - b.y[j]) <= 15;
  return close(0, 0) && close(a.x.length - 1, b.x.length - 1);
}
function dayOf(ms, tz) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
  return ["year", "month", "day"].map(t => p.find(x => x.type === t).value).join("");
}
/** ISO 8601（秒まで。Swift の JSONEncoder .iso8601 と同じ） */
const isoSec = ms => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

/**
 * 受け取った Stroke を、いまの raw に加える分だけにして RawBatch を作る（書き込みはしない）。
 * existing: raw/*.json の中身の配列。rawNames: raw/ のファイル名（"20261207-005" の形）。
 * 返り値の batch が null なら、新しい Stroke はない。
 */
function ingest(captured, existing, rawNames, { now = Date.now(), timeZone = "Asia/Tokyo", source = "offline" } = {}) {
  const r = { received: captured.length, duplicates: 0, misread: 0, testSheet: 0, clockCorrected: 0, added: 0, batch: null, name: null };
  const nonEmpty = captured.filter(c => Math.min(c.x.length, c.y.length, c.time.length) > 0);
  r.duplicates += captured.length - nonEmpty.length;
  const readable = nonEmpty.filter(c => !misread(c));
  r.misread = nonEmpty.length - readable.length;
  const valid = readable.filter(c => !onTestSheet(c));
  r.testSheet = readable.length - valid.length;
  if (!valid.length) return r;
  // ペン時計の補正: おかしな時刻の Stroke は、取り込みの 1 秒前に終わるようにずらす
  const ends = valid.filter(c => !plausible(c.time[0], now)).map(c => Math.max(...c.time));
  const offset = ends.length ? now - 1000 - Math.max(...ends) : null;
  let fresh = []; const seen = new Set();
  for (const c of valid) {
    const t0 = c.time[0];
    const eff = plausible(t0, now) ? null : t0 + (offset ?? 0);
    if (eff !== null) r.clockCorrected += 1;
    const s = makeStroke(c, eff);
    if (seen.has(s.id)) { r.duplicates += 1; continue; }
    seen.add(s.id); fresh.push(s);
  }
  fresh.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // 既存の Stroke との重複。ペン時計を補正した Stroke は ID の時刻が取り込みのたびに変わるので、
  // ペンの元の時刻（t0）と筆跡のハッシュ（ID の後ろ）で見る
  const sig = s => `${s.t0}|${String(s.id).split("-").pop()}`;
  if (fresh.some(s => s.id !== timeKey(s.t0) + "-" + String(s.id).split("-").pop())) {
    const known = new Set();
    for (const raw of existing) for (const s of raw.strokes || []) if (s.t0 != null) known.add(sig(s));
    fresh = fresh.filter(s => { if (known.has(sig(s))) { r.duplicates += 1; return false; } return true; });
    if (!fresh.length) return r;
  }
  // 既存の Stroke との重複（同じ ID、または同じ筆跡がリアルタイムとオフラインの両方で届いたもの）
  const loKey = timeKey(keyMs(fresh[0].id) - 5000), hiKey = timeKey(keyMs(fresh.at(-1).id) + 5000) + "~";
  const near = [];
  for (const raw of existing) for (const s of raw.strokes || []) if (s.id >= loKey && s.id <= hiKey) near.push(s);
  if (near.length) {
    const ids = new Set(near.map(s => s.id));
    fresh = fresh.filter(s => {
      if (ids.has(s.id) || near.some(e => nearDuplicate(e, s))) { r.duplicates += 1; return false; }
      return true;
    });
  }
  if (!fresh.length) return r;
  const day = dayOf(now, timeZone);
  const maxN = Math.max(0, ...rawNames.filter(n => n.startsWith(day + "-")).map(n => parseInt(n.split("-").at(-1), 10)).filter(Number.isFinite));
  const id = day + "-" + String(maxN + 1).padStart(3, "0");
  const batch = { id, importedAt: isoSec(now), source, strokes: fresh, timeZone, version: 2 };
  if (r.clockCorrected > 0) batch.clockOffsetMs = offset;
  r.batch = batch; r.name = id; r.added = fresh.length;
  return r;
}

/** RawBatch を、アプリ（Swift の JSONEncoder、sortedKeys・整形なし）と同じ文字列にする */
function encodeRaw(batch) {
  const sortKeys = v => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).filter(k => v[k] !== undefined && v[k] !== null).sort().map(k => [k, sortKeys(v[k])])) : v;
  return JSON.stringify(sortKeys(batch)).replace(/\//g, "\\/");
}

// ---------- 通信（ブラウザだけ） ----------
const WATCHDOG_MS = 30000;
const IOS = typeof navigator !== "undefined" && (/iPad|iPhone|iPod/.test(navigator.userAgent || "") || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
/** どんな値が投げられても読める文字列にする（ブラウザによっては数値や文字列を投げる） */
function describeError(e) {
  if (e == null) return "不明なエラー";
  if (typeof e !== "object") return `コード ${String(e)}`;
  const parts = [e.name && e.name !== "Error" ? e.name : "", e.message || "", e.code != null && !e.message ? `コード ${e.code}` : ""].filter(Boolean);
  return parts.join(" ") || String(e);
}
const inflate = async bytes => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());

class PenLink {
  constructor(log) {
    this.log = log || (() => {});
    this.device = null; this.notify = null; this.write = null;
    this.deframer = new Deframer();
    this.wq = Promise.resolve(); this.rq = Promise.resolve();
    this.version = null; this.setting = null; this.maxForce = 256;
    this.waiters = []; this.onEvent = null; this.closed = false;
  }
  static supported() { return typeof navigator !== "undefined" && !!navigator.bluetooth && typeof navigator.bluetooth.requestDevice === "function"; }
  /** 失敗した段階をエラーの文に付ける（ブラウザによってはエラーが数値だけなので） */
  async step(name, fn) {
    try { return await fn(); }
    catch (e) { const err = new Error(`${name}で失敗: ${describeError(e)}`); err.name = e?.name || "Error"; throw err; }
  }
  /** device を渡すと、選択画面を出さずにその機器へつなぎ直す */
  async connect(device = null) {
    // M1+（NWP-F55）は名前「Neosmartpen_M1+」だけを広告し、サービスの UUID では見つからない（iPad の Bluefy で確認）。
    // requestDevice は、押した操作の中ですぐ呼ぶこと（runImport の先頭）
    // iOS の Bluefy では、名前でもサービスでも絞り込むとペンが一覧に出ない（実機で確認）。iOS ではすべての機器を出す
    const optionalServices = [SERVICE_128, SERVICE_16];
    this.device = device || await this.step("ペンの選択", () => navigator.bluetooth.requestDevice(IOS
      ? { acceptAllDevices: true, optionalServices }
      : { filters: [{ namePrefix: "Neosmartpen" }, { services: [SERVICE_128] }, { services: [SERVICE_16] }], optionalServices }));
    // 同じ機器を次の取り込みでも使うので、切断の知らせは disconnect() で外す
    this.onGone = () => { this.closed = true; this.emit({ type: "disconnected" }); this.fail(new Error("ペンとの接続が切れました")); };
    this.device.addEventListener?.("gattserverdisconnected", this.onGone);
    this.log(`ペン「${this.device.name || "名前なし"}」につなぎます${device ? "（前に選んだペン）" : ""}`);
    const server = await this.step("接続", () => device ? this.reconnect() : this.device.gatt.connect());
    // SDK と同じく 128 bit のサービスを先に探し、なければ 16 bit（M1+ は 16 bit）
    const [n, w] = await this.step("サービスの取得", async () => {
      let svc = null;
      try { svc = await server.getPrimaryService(SERVICE_128); return [await svc.getCharacteristic(NOTIFY_128), await svc.getCharacteristic(WRITE_128)]; }
      catch { svc = await server.getPrimaryService(SERVICE_16); return [await svc.getCharacteristic(NOTIFY_16), await svc.getCharacteristic(WRITE_16)]; }
    });
    this.notify = n; this.write = w;
    n.addEventListener("characteristicvaluechanged", e => {
      const v = e.target.value, bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      for (const p of this.deframer.push(bytes)) this.rq = this.rq.then(() => this.handle(p)).catch(err => this.fail(new Error("受信の処理で失敗: " + describeError(err))));
    });
    await this.step("通知の開始", () => n.startNotifications());
    this.send(req.version());
    const v = await this.step("ペンの情報の読み取り", () => this.wait(p => p[0] === CMD.RES_VERSION_INFO, 15000));
    if (v[1] !== 0) throw new Error("ペンが接続を受け付けませんでした");
    this.version = parseVersion(v.slice(4, 4 + u16(v, 2)));
    this.log(`ペン: ${this.version?.deviceName || "?"}（ファームウェア ${this.version?.firmware || "?"}、プロトコル ${this.version?.protocol || "?"}）`);
    this.send(req.setting());
    const s = await this.readSetting();
    if (s) this.log(`ペンの設定: オフライン保存 ${s.offlineSave ? "オン" : "オフ"}（値 ${s.offlineRaw}）・メモリ ${s.memoryUsed}% 使用・電池 ${s.battery}%・PIN ${s.lock ? "あり" : "なし"}`);
    return s;
  }
  async readSetting() {
    const p = await this.wait(q => q[0] === CMD.RES_PEN_STATE, 15000);
    if (p[1] !== 0) throw new Error("ペンの設定を読めませんでした");
    this.setting = parseSetting(p.slice(4, 4 + u16(p, 2)));
    if (this.setting?.maxPressure) this.maxForce = this.setting.maxPressure;
    return this.setting;
  }
  /** PIN を送る。true なら通った。false なら誤り（this.setting.retry を更新） */
  async password(pin) {
    this.send(req.password(pin));
    const p = await this.wait(q => q[0] === CMD.RES_COMPARE_PWD, 15000);
    if (p[1] !== 0) throw new Error("PIN の確認に失敗しました");
    const d = p.slice(4);
    if (d[0] === 1) { this.send(req.setting()); await this.readSetting().catch(() => {}); return true; }
    if (this.setting) { this.setting.retry = d[1]; }
    return false;
  }
  /** ペンに残っているノートの一覧 */
  async listNotes() {
    this.send(req.noteList());
    const p = await this.wait(q => q[0] === CMD.RES1_OFFLINE_NOTE_LIST, WATCHDOG_MS);
    if (p[1] !== 0) throw new Error("ペンのノート一覧を読めませんでした");
    return parseNoteList(p.slice(4, 4 + u16(p, 2)));
  }
  /** 1 冊のノートの筆跡を受け取る（ペン側は消さない）。onPct には 0〜100 を渡す。
   *  壊れた区切りがあっても続けるが、そのときは complete が false になる */
  async fetchNote(nt, onPct) {
    const got = [];
    let complete = true;
    this.send(req.offlineData(nt.section, nt.owner, nt.note));
    const info = await this.wait(q => q[0] === CMD.RES1_OFFLINE_DATA_INFO, WATCHDOG_MS);
    if (info[1] !== 0) throw new Error("ペンからの転送が始まりませんでした");
    const d = info.slice(4);
    const total = u32(d, 4), count = u32(d, 0);
    this.log(`ノート ${nt.section}.${nt.owner}.${nt.note}: ${count} 画`);
    if (count === 0 || total === 0) return { strokes: got, count, total, complete };
    let recv = 0;
    for (;;) {
      const q = await this.wait(x => x[0] === CMD.REQ2_OFFLINE_DATA, WATCHDOG_MS);
      const h = parseOfflineHeader(q.slice(3, 3 + OFFLINE_HEADER));
      const body = Uint8Array.from(q.slice(3 + OFFLINE_HEADER, 3 + OFFLINE_HEADER + (h.isZip ? h.sizeAfterZip : h.sizeBeforeZip)));
      const end = h.position === 2;
      let data = null;
      try { data = h.isZip ? await inflate(body) : body; if (data.length !== h.sizeBeforeZip) throw new Error("size"); }
      catch { data = null; }
      this.send(req.ack(h.packetId, !!data, !end));
      if (data) got.push(...parseOfflineStrokes(data, h, this.maxForce));
      else { complete = false; this.log("壊れた区切りが 1 つありました（ペンに再送を頼みました）"); }
      recv += h.sizeBeforeZip;
      onPct?.(end ? 100 : Math.min(99, Math.round(recv * 100 / total)), got.length);
      if (end) break;
    }
    return { strokes: got, count, total, complete };
  }
  /** ノートの画数と大きさだけを聞く（転送を頼み、最初の区切りで止める）。消す直前に、書き足されていないかを確かめる */
  async peekNote(nt) {
    this.send(req.offlineData(nt.section, nt.owner, nt.note));
    const info = await this.wait(q => q[0] === CMD.RES1_OFFLINE_DATA_INFO, WATCHDOG_MS);
    if (info[1] !== 0) throw new Error("ペンからノートの情報を読めませんでした");
    const d = info.slice(4), count = u32(d, 0), total = u32(d, 4);
    if (count > 0 && total > 0) {
      const q = await this.wait(x => x[0] === CMD.REQ2_OFFLINE_DATA, WATCHDOG_MS);
      const h = parseOfflineHeader(q.slice(3, 3 + OFFLINE_HEADER));
      this.send(req.ack(h.packetId, true, false));   // ここで止める
      await new Promise(r => setTimeout(r, 300));
    }
    return { count, total };
  }
  /** ペンに残っている筆跡をすべて受け取る（ペン側は消さない）。途中で失敗しても、それまでの分を返す */
  async fetchOffline(progress) {
    const got = [], notes = [];
    let error = null;
    try {
      const list = await this.listNotes();
      this.log(`ペンに残っているノート: ${list.length} 冊`);
      for (let i = 0; i < list.length; i++) {
        const nt = list[i];
        progress?.({ note: i + 1, notes: list.length, pct: 0, strokes: got.length });
        const base = got.length;
        const r = await this.fetchNote(nt, (pct, n) => progress?.({ note: i + 1, notes: list.length, pct, strokes: base + n }));
        got.push(...r.strokes);
        notes.push({ ...nt, count: r.count, total: r.total, complete: r.complete, strokes: r.strokes });
        await new Promise(r => setTimeout(r, 300));
      }
    } catch (e) { error = e; }
    return { strokes: got, notes, error };
  }
  /** ノートをペンから消す（REQ_DEL_OFFLINE_DATA_NOTE 0x25）。同じ section・owner のノートだけを 1 回で送る。
   *  消えたノートの番号を返す */
  async deleteNotes(section, owner, notes) {
    this.send(req.deleteNotes(section, owner, notes));
    const p = await this.wait(q => q[0] === CMD.RES_DEL_OFFLINE_DATA_NOTE, WATCHDOG_MS);
    if (p[1] !== 0) throw new Error("ペンがノートの消去を受け付けませんでした");
    const d = p.slice(4, 4 + u16(p, 2)), n = d[0] || 0, out = [];
    for (let i = 0; i < n && 1 + i * 4 + 4 <= d.length; i++) out.push(u32(d, 1 + i * 4));
    return out;
  }
  // リアルタイム送信（UsingNote、0x11）は、受信テストと較正のときだけ頼む。頼むとペンは接続中の筆跡を本体に残さずに送ってくる
  // （頼まなければ本体に残る。2026-12-09 に実機で確認）。受信テスト・較正の筆跡はライブラリに入れないのでそれでよいが、
  // ページが裏に回ると受け取れずに失われるので、裏に回ったら・ほかのタブへ移ったら・しばらく書かなければ切断する
  /** リアルタイム送信を頼む（UsingNoteAll） */
  async requestRealtime() {
    this.send([CMD.SET_NOTE_LIST, ...le16(2), 0xff, 0xff]);
    const p = await this.wait(q => q[0] === CMD.RES_SET_NOTE_LIST, WATCHDOG_MS);
    if (p[1] !== 0) throw new Error("ペンがリアルタイム送信を受け付けませんでした");
    this.realtime = true;
  }
  /** ペンの設定を変える（SET_PEN_STATE 0x05。type は PenSetupType）。変えたあとの設定を読み直して返す */
  async setPenState(type, value) {
    this.send([CMD.SET_PEN_STATE, ...le16(1 + value.length), type, ...value]);
    const p = await this.wait(q => q[0] === CMD.RES_SET_PEN_STATE, WATCHDOG_MS);
    if (p[1] !== 0) throw new Error("ペンが設定の変更を受け付けませんでした");
    this.send(req.setting());
    return await this.readSetting();
  }
  /** 前に選んだペンにつなぎ直す。ブラウザを開き直したあとは、電波（広告）を一度受けないとつながらないことがあるので、
   *  まずそのままつなぎ、だめなら watchAdvertisements で広告を待ってからもう一度つなぐ。どちらも時間を区切る */
  async reconnect() {
    const timeout = (ms, msg) => new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms));
    try { return await Promise.race([this.device.gatt.connect(), timeout(8000, "応答がありません")]); }
    catch (first) {
      this.log(`そのままではつながりませんでした（${describeError(first)}）`);
      if (typeof this.device.watchAdvertisements !== "function") { this.log("このブラウザには、ペンの電波を待つ機能（watchAdvertisements）がありません"); throw first; }
      try { this.device.gatt.disconnect(); } catch {}
      this.log("ペンの電波を待ちます（ペン先を押して起こしてください）");
      const ac = typeof AbortController === "function" ? new AbortController() : null;
      try {
        await Promise.race([new Promise((res, rej) => {
          this.device.addEventListener("advertisementreceived", () => res(), { once: true });
          this.device.watchAdvertisements(ac ? { signal: ac.signal } : undefined).catch(rej);
        }), timeout(10000, "ペンの電波が見つかりません")]);
      } finally { try { ac?.abort(); } catch {} }
      this.log("ペンの電波を受けました。つなぎます");
      return await Promise.race([this.device.gatt.connect(), timeout(10000, "応答がありません")]);
    }
  }
  disconnect() {
    // つなぎかけ（時間切れ）も止めるため、connected でなくても呼ぶ
    try { this.device?.gatt?.disconnect(); } catch {}
    try { if (this.onGone) this.device?.removeEventListener?.("gattserverdisconnected", this.onGone); } catch {}
    this.closed = true;
  }
  /** このサイトに前に許可したペン（getDevices。Chrome は設定で有効にしたときだけ、Bluefy は 3.0 から）。なければ null */
  static async remembered(preferId) {
    try {
      if (typeof navigator.bluetooth?.getDevices !== "function") return null;
      const all = await navigator.bluetooth.getDevices();
      return all.find(d => preferId && d.id === preferId) || all.find(d => /^Neosmartpen/i.test(d.name || "")) || null;
    } catch { return null; }
  }

  // --- 内部 ---
  send(bytes) {
    const data = frame(bytes);
    // 20 バイトずつ送る（アプリの SDK の既定の MTU と同じ。ペンは STX〜ETX でつなぎ直す）
    this.wq = this.wq.then(async () => {
      for (let i = 0; i < data.length; i += 20) {
        const part = data.slice(i, i + 20);
        if (this.write.writeValueWithResponse) await this.write.writeValueWithResponse(part); else await this.write.writeValue(part);
      }
    }).catch(e => this.fail(new Error("ペンへの送信で失敗: " + describeError(e))));
    return this.wq;
  }
  emit(e) { try { this.onEvent?.(e); } catch {} }
  handle(p) {
    if (!p.length) return;
    if (p[0] === CMD.EVENT_POWER_OFF) { this.emit({ type: "poweroff" }); this.fail(new Error("ペンの電源が切れました")); return; }
    if (p[0] === CMD.EVENT_BATT_ALARM) { this.emit({ type: "battery", level: p[3] }); return; }
    if (RT_EVENTS.has(p[0])) { this.realtimePacket(p[0], p.slice(3, 3 + u16(p, 1))); return; }
    const i = this.waiters.findIndex(w => w.match(p));
    if (i >= 0) { const w = this.waiters.splice(i, 1)[0]; clearTimeout(w.timer); w.resolve(p); }
    // 待っていないパケットは捨てる
  }
  wait(match, ms) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("ペンとの接続が切れています"));
      const w = { match, resolve, reject };
      w.timer = setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) this.waiters.splice(i, 1); reject(new Error("ペンからの応答が途切れました")); }, ms);
      this.waiters.push(w);
    });
  }
  fail(err) { const ws = this.waiters.splice(0); for (const w of ws) { clearTimeout(w.timer); w.reject(err); } }
  /** リアルタイムの点を線にまとめる（PenCommParser の EVENT_* と PenSession.handleDot）。線ができたら { type: "stroke" } を出す */
  realtimePacket(cmd, d) {
    const rt = this.rt || (this.rt = { page: null, down: false, t: 0, cur: null });
    const finish = () => { if (rt.cur?.x.length) this.emit({ type: "stroke", stroke: rt.cur }); rt.cur = null; };
    if (cmd === 0x69 || cmd === 0x63) {            // 書き始め（0x63 は先頭が 0 = 下ろした、1 = 上げた）
      if (d.length < 14) return;
      if (cmd === 0x63 && d[0] === 1) { finish(); return; }
      finish(); rt.down = true; rt.t = u64(d, 1);
    } else if (cmd === 0x6a) {                     // 書き終わり
      finish();
    } else if (cmd === 0x6b || cmd === 0x64) {     // ページが変わった
      const q = d.length >= 13 && cmd === 0x6b ? d.slice(1) : d;
      if (q.length < 12) return;
      if (rt.cur) { finish(); rt.down = true; }
      rt.page = { section: q[3], owner: u32(q, 0) & 0x00ffffff, book: u32(q, 4), page: u32(q, 8) };
    } else if (cmd === 0x6c || cmd === 0x65) {     // 点
      const q = d.length >= 14 ? d.slice(1) : d;
      if (q.length < 13 || !rt.page) return;
      rt.t += q[0];
      if (rt.down || !rt.cur) { finish(); rt.cur = { page: { ...rt.page }, x: [], y: [], force: [], time: [] }; rt.down = false; }
      rt.cur.x.push(u16(q, 3) + q[7] * 0.01); rt.cur.y.push(u16(q, 5) + q[8] * 0.01);
      rt.cur.force.push(u16(q, 1) / this.maxForce); rt.cur.time.push(rt.t);
    }
  }
}
const RT_EVENTS = new Set([0x63, 0x64, 0x65, 0x69, 0x6a, 0x6b, 0x6c]);

// ---------- 画面（penarchive.html のタブ「ペン」） ----------
const PENDING_KEY = "pa.pen.pending";   // 保存が済んでいない受信分（このブラウザの控え）
const PIN_KEY = "pa.pen.pin";            // 覚えた PIN（端末の ID → PIN）
const MIN_REMAINING = 3;                  // 誤りの残りがこれより少ないときは PIN を送らない
let host = null;
const ui = { phase: "idle", log: [], progress: null, result: null, error: "", link: null, pinAsk: null, available: null, known: null };
const LAST_PEN_KEY = "pa.pen.last";
// 前のペンへの接続が失敗したら、次からは選択画面を先に出す（ブラウザを開き直すとつながらないことがある）。
// このタブで選び直したあとは、前のペンでつながる
const KNOWN_FAILED_KEY = "pa.pen.knownFailed";
let pickedHere = false;
const knownFirst = () => { if (pickedHere) return true; try { return !localStorage.getItem(KNOWN_FAILED_KEY); } catch { return true; } };
const setKnownFailed = v => { try { if (v) localStorage.setItem(KNOWN_FAILED_KEY, "1"); else localStorage.removeItem(KNOWN_FAILED_KEY); } catch {} };
/** 前に選んだペンを探しておく（押したときにすぐつなぎ始められるように、先に済ませる） */
async function findKnown() {
  let last = null; try { last = localStorage.getItem(LAST_PEN_KEY); } catch {}
  ui.known = await PenLink.remembered(last); refresh();
}

const escH = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function log(t) { ui.log.push(`${new Date().toLocaleTimeString()} ${t}`); if (ui.log.length > 200) ui.log.shift(); refresh(); }
function refresh() { if (host && host.currentTab?.() === "pen") { const v = document.getElementById("view"); if (v) v.innerHTML = view(); } }
function loadPending() { try { const v = JSON.parse(localStorage.getItem(PENDING_KEY) || "null"); return v && Array.isArray(v.strokes) ? v : null; } catch { return null; } }
function storePending(strokes) {
  const old = loadPending();
  const all = (old?.strokes || []).concat(strokes);
  try { localStorage.setItem(PENDING_KEY, JSON.stringify({ at: Date.now(), strokes: all })); return true; } catch { return false; }
}
function clearPending() { try { localStorage.removeItem(PENDING_KEY); } catch {} }
function pins() { try { return JSON.parse(localStorage.getItem(PIN_KEY) || "{}"); } catch { return {}; } }
function setPin(id, pin) { try { const m = pins(); if (pin) m[id] = pin; else delete m[id]; localStorage.setItem(PIN_KEY, JSON.stringify(m)); } catch {} }

function view() {
  const pend = loadPending();
  let h = `<h2>ペンから取り込む</h2>`;
  if (!supported) {
    return h + `<div class="status"><b>このブラウザでは使えません</b><div class="mute" style="font-size:14px;margin-top:4px">`
      + `Chrome・Edge（Mac・Windows・Android）か、iPad・iPhone では Bluefy で開いてください。</div></div>`;
  }
  if (IOS) h += `<p class="mute">一覧に近くの機器がすべて出るので、「Neosmartpen」を探して選んでください。</p>`;
  if (ui.available === false) h += `<p class="warn">Bluetooth が使えません（切れているか、許可されていません）。</p>`;
  h += `<div class="bar" style="margin:10px 0">`;
  const busy = !["idle", "done", "error"].includes(ui.phase) || !!live.link;
  if (ui.known && knownFirst()) h += `<button class="primary" data-pen-act="importKnown" ${busy ? "disabled" : ""}>取り込む（${escH(ui.known.name || "前のペン")}）</button> <button data-pen-act="import" ${busy ? "disabled" : ""}>ペンを選び直す</button>`;
  else if (ui.known) h += `<button class="primary" data-pen-act="import" ${busy ? "disabled" : ""}>ペンを選んで取り込む</button> <button data-pen-act="importKnown" ${busy ? "disabled" : ""}>前のペン（${escH(ui.known.name || "名前なし")}）で試す</button>`;
  else h += `<button class="primary" data-pen-act="import" ${busy ? "disabled" : ""}>ペンを選んで取り込む</button>`;
  if (busy && ui.link && !live.link) h += ` <button data-pen-act="stop">中止</button>`;
  h += ` <label class="mute" style="font-size:14px;white-space:nowrap"><input type="checkbox" data-pen-autodel ${autoDelete() ? "checked" : ""} ${busy ? "disabled" : ""}> 取り込んだらペンから消す</label>`;
  if (pend && !busy) h += ` <button data-pen-act="retry">控えの ${pend.strokes.length} 画を保存し直す</button> <button class="danger" data-pen-act="drop">控えを捨てる</button>`;
  h += `</div>`;
  const s = ui.link?.setting;
  if (s && busy && !live.link) h += `<p class="mute">電池 ${s.battery}%${s.charging ? "（充電中）" : ""}・ペンのメモリ ${s.memoryUsed}% 使用</p>`;
  const label = { connecting: "ペンにつないでいます…", pin: "PIN を入れてください", fetching: "受信中…", saving: "保存中…", clearing: "保存を確かめて、ペンから消しています…" }[ui.phase];
  if (ui.phase === "clearing") h += `<div class="status" style="background:#d33;color:#fff;font-size:20px;font-weight:700;padding:14px 16px">ペンで書かないでください（ペンから消しています）</div>`;
  else if (label) h += `<p><b>${label}</b></p>`;
  if (ui.cleared && !busy) h += `<div class="status" style="background:#2a7;color:#fff;font-weight:700">${ui.cleared.deleted.length ? "消し終わりました。" : ""}書いて大丈夫です。</div>`;
  if ((ui.phase === "fetching" || ui.phase === "clearing") && ui.progress) { const p = ui.progress; h += `<p>ノート ${p.note} / ${p.notes}・${p.pct}%・${p.strokes} 画</p><progress max="100" value="${p.pct}" style="width:100%"></progress>`; }
  if (ui.phase === "pin" && ui.pinAsk) {
    const a = ui.pinAsk;
    h += `<div class="status"><div class="row">PIN（ペンに設定した 4 桁）: <input id="penPin" type="password" inputmode="numeric" autocomplete="off" size="8"> `
      + `<label class="mute"><input type="checkbox" id="penPinKeep"> このブラウザに覚える</label> <button class="primary" data-pen-act="pin">送る</button> <button data-pen-act="stop">やめる</button></div>`
      + `<div class="mute" style="font-size:13px">誤りの残り ${a.remaining} 回（誤りが続くとペンが初期化されます）</div></div>`;
  }
  if (ui.error) h += `<p class="warn">${escH(ui.error)}</p>`;
  if (ui.result) {
    const r = ui.result;
    h += `<div class="status"><b>${r.batch ? `${r.added} 画を加えました（raw/${escH(r.name)}.json）` : r.received ? "新しい筆跡はありませんでした（すべて取り込み済み）" : "ペンに筆跡はありませんでした"}</b>`
      + `<div class="mute" style="font-size:13px">受け取った ${r.received} 画・取り込み済み ${r.duplicates} 画`
      + (r.misread ? `・読み誤り ${r.misread} 画` : "") + (r.testSheet ? `・試験用紙 ${r.testSheet} 画` : "")
      + (r.clockCorrected ? `・ペン時計を補正 ${r.clockCorrected} 画` : "") + `</div>`
      + (r.message ? `<div class="mute" style="font-size:13px">${escH(r.message)}</div>` : "") + `</div>`;
  }
  if (ui.cleared) {
    const c = ui.cleared, n = c.deleted.reduce((a, d) => a + d.strokes, 0);
    h += `<div class="status"><b>${c.deleted.length ? `ペンからノート ${c.deleted.length} 冊（${n} 画）を消しました` : "ペンから消したノートはありません"}</b>`
      + (c.kept.length ? `<div class="mute" style="font-size:13px">残したノート ${c.kept.length} 冊: ${c.kept.map(k => `${escH(k.id)}（${escH(k.why)}）`).join("、")}</div>` : "") + `</div>`;
  }
  h += clearView(busy);
  h += liveView(busy);
  if (ui.log.length) h += `<details class="more"><summary>通信の記録</summary><pre style="font-size:12px;white-space:pre-wrap">${escH(ui.log.join("\n"))}</pre></details>`;
  return h;
}

/** 「ペンを空にする」の欄。押し間違えないよう、開いて、もう一度押す 2 段にする */
function clearView(busy) {
  let h = `<details class="more" data-pen-clear ${ui.clearAsk ? "open" : ""}><summary>ペンを空にする</summary>`
    + `<p class="mute">未取り込みの画があるノートは残します。消している間は書かないでください。</p>`;
  const pend = loadPending();
  if (pend) h += `<p class="warn">まだ保存していない控えがあるので、先に保存し直してください。</p>`;
  else if (ui.known && knownFirst()) h += `<button class="danger" data-pen-act="clearKnown" ${busy ? "disabled" : ""}>ペンを空にする（${escH(ui.known.name || "前のペン")}）</button> <button data-pen-act="clear" ${busy ? "disabled" : ""}>ペンを選んで空にする</button>`;
  else h += `<button class="danger" data-pen-act="clear" ${busy ? "disabled" : ""}>ペンを選んで空にする</button>`;
  return h + `</details>`;
}

let running = false;
/** PIN が要るペンなら、覚えた PIN（誤り 0 回のときだけ）か入力した PIN を送る */
async function authorize(link, s) {
  if (!s?.lock) return;
  const id = link.device?.id || "pen", saved = pins()[id];
  let triedSaved = false;
  while (s.lock) {
    const remaining = s.maxRetry - s.retry;
    if (saved && !triedSaved && s.retry === 0) {
      triedSaved = true; log("覚えた PIN を送ります");
      if (await link.password(saved)) break;
      setPin(id, null); s = link.setting; continue;
    }
    if (remaining < MIN_REMAINING) throw new Error(`PIN の誤りの残りが ${remaining} 回なので、このページからは送りません。iPad のアプリで接続してください。`);
    const pin = await askPin(remaining);
    if (await link.password(pin.pin)) { if (pin.keep) setPin(id, pin.pin); break; }
    log("PIN が違います"); s = link.setting;
  }
  log("PIN が通りました");
}
async function runImport(known = null) {
  if (running) return;   // 連打で選択画面を何度も開かない
  running = true;
  const link = new PenLink(log); ui.link = link;
  link.onEvent = e => { if (e.type === "disconnected") log("ペンとの接続が切れました"); };
  // ブラウザの選択画面は、押した操作の中ですぐ呼ばないと開かない・すぐ閉じることがある（iOS の Bluefy など）。
  // 画面の書き換えより先に、ペンの選択を始める
  const connecting = link.connect(known);
  ui.error = ""; ui.result = null; ui.cleared = null; ui.progress = null; ui.phase = "connecting"; refresh();
  try {
    let s = await connecting;
    try { localStorage.setItem(LAST_PEN_KEY, link.device.id); } catch {}
    if (known) setKnownFailed(false); else pickedHere = true;
    await authorize(link, s);
    ui.phase = "fetching"; refresh();
    const got = await link.fetchOffline(p => { ui.progress = p; refresh(); });
    // 取り込んだら消すときは、保存して確かめるまでつないだままにする（つないでいても、書いたものはペン本体に残る）
    const del = autoDelete() && got.notes.length > 0;
    if (!del) link.disconnect();
    if (got.error) log("受信が途中で止まりました: " + got.error.message);
    log(`受け取った筆跡: ${got.strokes.length} 画`);
    if (got.strokes.length) {
      // 控え（localStorage）は 5 MB ほどしか置けない。置けなくても、受け取った分をそのまま保存する
      const stored = storePending(got.strokes);
      if (!stored) log(`このブラウザに控えを置けませんでした（容量。${got.strokes.length} 画）。控えなしで、このまま保存します`);
      ui.phase = "saving"; refresh();
      await savePending(stored ? null : got.strokes);
    } else ui.result = { received: 0, duplicates: 0, added: 0, message: got.error ? "" : "" };
    if (got.error) ui.error = `受信が途中で止まりました（受け取った分は保存しました）: ${got.error.message}。もう一度取り込めば続きを受け取れます。`;
    if (del) {
      ui.phase = "clearing"; ui.progress = null; refresh();
      try { ui.cleared = await deleteImported(link, got.notes); }
      catch (e) { ui.error = (ui.error ? ui.error + " " : "") + `取り込んだ分は保存しましたが、ペンからは消していません（${describeError(e)}）。`; log("消去を中断: " + describeError(e)); }
      link.disconnect();
    }
    ui.phase = "done";
  } catch (e) {
    link.disconnect();
    ui.phase = "error";
    if (known && !pickedHere) setKnownFailed(true);
    ui.error = known ? `前に選んだペンにつながりませんでした（${describeError(e)}）。「${knownFirst() ? "ペンを選び直す" : "ペンを選んで取り込む"}」でペンを選んでください。`
      : e?.name === "NotFoundError" ? "ペンが選ばれませんでした。一覧に出ないときは、ペン先を押してペンを起こし、iPad のアプリなどほかの機器につながっていないかを確かめてください。" : describeError(e);
    log("中断: " + ui.error);
  } finally { running = false; ui.link = null; ui.pinAsk = null; refresh(); findKnown(); }
}

// ---------- 取り込んだらペンから消す ----------
// 取り込みのあと、GitHub から読み直して、受け取ったノートの画がすべて保存されていると確かめてから、そのノートを消す。
// 消す直前に、そのノートの画数と大きさを聞き直し、受け取ったときと違えば（取り込み中に書き足された）消さずに残す。
const AUTO_DELETE_KEY = "pa.pen.autoDelete";
const autoDelete = () => { try { return localStorage.getItem(AUTO_DELETE_KEY) !== "0"; } catch { return false; } };
async function deleteImported(link, notes) {
  const deleted = [], kept = [];
  const { L } = host;
  const unsaved = nt => {
    const rawNames = [...L.files.keys()].filter(p => /^raw\/[^/]+\.json$/.test(p)).map(p => p.slice(4, -5));
    const timeZone = (L.rawList || []).find(x => x?.timeZone)?.timeZone || "Asia/Tokyo";
    return ingest(nt.strokes, L.rawList || [], rawNames, { now: Date.now(), timeZone }).added;
  };
  // GitHub の main を読み直す（暗号化したライブラリなら復号して）。保存の直後は古い main が返ることがあるので、合わなければ少し待って読み直す
  for (let i = 0; i < 3; i++) {
    if (i) { log("保存したはずの画が見つからないので、少し待って読み直します"); await new Promise(r => setTimeout(r, 3000 * i)); }
    await host.loadAll(true);
    if (!notes.some(nt => nt.complete && unsaved(nt) > 0)) break;
  }
  for (const nt of notes) {
    const id = `${nt.section}.${nt.owner}.${nt.note}`;
    if (!nt.complete) { kept.push({ id, why: "受信が欠けた" }); continue; }
    const dry = { added: unsaved(nt) };
    if (dry.added > 0) { kept.push({ id, why: `保存を確かめられない ${dry.added} 画` }); log(`ノート ${id}: 保存を確かめられない ${dry.added} 画があるので残します`); continue; }
    const now = await link.peekNote(nt);
    if (now.count !== nt.count || now.total !== nt.total) { kept.push({ id, why: "取り込み中に書き足された" }); log(`ノート ${id}: 取り込み中に書き足されたので残します（${nt.count} → ${now.count} 画）`); continue; }
    const gone = await link.deleteNotes(nt.section, nt.owner, [nt.note]);
    deleted.push({ id, strokes: nt.strokes.length });
    log(`ノート ${id}: 保存を確かめたので消しました（ペンの返事: ${gone.length ? gone.join(", ") : "番号なし"}）`);
    await new Promise(r => setTimeout(r, 300));
  }
  return { deleted, kept };
}

/** ペンを空にする: ノートごとに受け取り直し、すべての画が GitHub の main にあれば、すぐそのノートを消す */
async function runClear(known = null) {
  if (running || loadPending()) return;
  running = true; ui.clearAsk = true;
  const link = new PenLink(log); ui.link = link;
  link.onEvent = e => { if (e.type === "disconnected") log("ペンとの接続が切れました"); };
  const connecting = link.connect(known);   // 選択画面は押した操作の中ですぐ開く（runImport と同じ）
  ui.error = ""; ui.result = null; ui.cleared = null; ui.progress = null; ui.phase = "connecting"; refresh();
  const deleted = [], kept = [];
  try {
    const s = await connecting;
    try { localStorage.setItem(LAST_PEN_KEY, link.device.id); } catch {}
    if (known) setKnownFailed(false); else pickedHere = true;
    await authorize(link, s);
    ui.phase = "clearing"; refresh();
    // 確かめる相手は、いま GitHub にある main（コミット済みの分だけを「取り込み済み」とみなす）
    await host.loadAll(true);
    const { L } = host;
    const rawNames = [...L.files.keys()].filter(p => /^raw\/[^/]+\.json$/.test(p)).map(p => p.slice(4, -5));
    const timeZone = (L.rawList || []).find(x => x?.timeZone)?.timeZone || "Asia/Tokyo";
    const list = await link.listNotes();
    log(`ペンに残っているノート: ${list.length} 冊`);
    for (let i = 0; i < list.length; i++) {
      const nt = list[i], id = `${nt.section}.${nt.owner}.${nt.note}`;
      ui.progress = { note: i + 1, notes: list.length, pct: 0, strokes: 0 }; refresh();
      const r = await link.fetchNote(nt, (pct, n) => { ui.progress = { note: i + 1, notes: list.length, pct, strokes: n }; refresh(); });
      if (!r.complete) { kept.push({ id, why: "受信が欠けた" }); log(`ノート ${id}: 受信が欠けたので残します`); continue; }
      const dry = ingest(r.strokes, L.rawList || [], rawNames, { now: Date.now(), timeZone });
      if (dry.added > 0) { kept.push({ id, why: `未取り込み ${dry.added} 画` }); log(`ノート ${id}: まだ取り込まれていない ${dry.added} 画があるので残します`); continue; }
      // 確かめた直後に消す（この間に書いた画が消える隙間を、できるだけ短くする）
      const gone = await link.deleteNotes(nt.section, nt.owner, [nt.note]);
      deleted.push({ id, strokes: r.strokes.length });
      log(`ノート ${id}: ${r.strokes.length} 画がすべて取り込み済みなので消しました（ペンの返事: ${gone.length ? gone.join(", ") : "番号なし"}）`);
      await new Promise(r => setTimeout(r, 300));
    }
    link.disconnect();
    ui.phase = "done";
  } catch (e) {
    link.disconnect();
    ui.phase = "error";
    ui.error = (known ? "前に選んだペンにつながらないか、途中で止まりました" : "途中で止まりました") + `（${describeError(e)}）。消えたのは下に出ているノートだけです。`;
    log("中断: " + ui.error);
  } finally {
    ui.cleared = { deleted, kept };
    running = false; ui.link = null; ui.pinAsk = null; refresh(); findKnown();
  }
}
let pinResolve = null, pinReject = null;
function askPin(remaining) {
  const prev = ui.phase; ui.phase = "pin"; ui.pinAsk = { remaining }; refresh();
  setTimeout(() => document.getElementById("penPin")?.focus(), 0);
  return new Promise((res, rej) => { pinResolve = res; pinReject = rej; }).finally(() => { ui.phase = prev; ui.pinAsk = null; refresh(); });
}

/** 控えの受信分を、最新の main に 1 つのコミットで保存する（raw と、それに合わせた manifest・レポート） */
async function savePending(direct = null) {
  // direct: 控えに置けなかった受信分（控えに前の分が残っていれば、それと合わせて保存する）
  const pend = direct ? { strokes: (loadPending()?.strokes || []).concat(direct) } : loadPending();
  if (!pend?.strokes?.length) return;
  const { L, E, api, repoPath, nfc } = host;
  const branch = host.branch || "main";
  for (let attempt = 0; attempt < 3; attempt++) {
    await host.loadAll(true);
    const now = Date.now();
    // 取り込み月を決めるタイムゾーンは、ライブラリの既存の生データに合わせる（なければこの端末の設定）
    const timeZone = (L.rawList || []).find(x => x?.timeZone)?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Tokyo";
    const rawNames = [...L.files.keys()].filter(p => /^raw\/[^/]+\.json$/.test(p)).map(p => p.slice(4, -5));
    const r = ingest(pend.strokes, L.rawList || [], rawNames, { now, timeZone });
    if (!r.batch) { clearPending(); ui.result = r; await host.loadAll(); host.render(); return; }
    const files = [[`raw/${r.name}.json`, encodeRaw(r.batch)]];
    let summary = "";
    // 編成し直して manifest とレポートを書く。失敗しても生データだけは保存する（編成は次の保存で直る）
    try {
      // manifest には宣言が確定した取り込みだけを使う（新しい取り込みは、宣言が確定するまで出さない）。宣言の筆跡（commands/）は全部から
      const allRaws = [...(L.rawList || []), r.batch];
      const shown = host.confirmedRawList ? host.confirmedRawList(allRaws, L.corr?.items || [], new Map([[r.batch, r.name]])) : allRaws;
      const org = raws => E.organize({ raws, corrections: L.corr, pins: L.pins, settings: L.settings, templates: L.templates, recognitionCache: host.recCache });
      const res = org(shown), resAll = shown.length === allRaws.length ? res : org(allRaws);
      const keep = new Set();
      for (const { path, manifest } of res.notes) {
        const p = nfc(path + "/manifest.json"); keep.add(p);
        const b = L.base.get(manifest.id);
        if (b && nfc(b.path) === p && E.canonJSON(b.m) === E.canonJSON(manifest)) continue;
        files.push([L.files.get(p)?.path || p, E.appleJSON(manifest)]);
      }
      for (const b of L.base.values()) if (!keep.has(nfc(b.path))) files.push([b.path, null]);
      const rep = E.buildReport([...L.base.values()].map(b => b.m), res, new Date(now));
      const json = { ...rep.json, id: r.name, replayedFrom: r.batch.strokes[0].id };
      files.push([`reports/${r.name}.json`, E.appleJSON(json)]);
      // 宣言の筆跡（commands/<取り込み>.json。暗号化したライブラリでも平文）。新しい取り込みの分と、読みの変わった前の分
      if (host.commandFileChanges) for (const f of await host.commandFileChanges(resAll, L.corr?.items || [], { name: r.name, strokes: r.batch.strokes })) files.push(f);
      summary = `, 新しいシート ${json.newPages}, 宣言 ${json.events.length}`;
    } catch (e) { r.message = "編成し直せなかったので、生データだけ保存しました（次の保存で整理し直されます）: " + e.message; }
    const message = `取り込み ${r.name}: Stroke ${r.added}${summary}（ブラウザ・ペン）`;
    const tree = await api(repoPath(`/git/trees`), { method: "POST", body: JSON.stringify({ base_tree: L.head.tree,
      tree: files.map(([path, text]) => text === null ? { path, mode: "100644", type: "blob", sha: null } : { path, mode: "100644", type: "blob", content: text }) }) });
    const commit = await api(repoPath(`/git/commits`), { method: "POST", body: JSON.stringify({ message, tree: tree.sha, parents: [L.head.sha] }) });
    try { await api(repoPath(`/git/refs/heads/${branch}`), { method: "PATCH", body: JSON.stringify({ sha: commit.sha, force: false }) }); }
    catch (e) { if ((e.status === 422 || e.status === 409) && attempt < 2) continue; throw e; }
    clearPending();
    ui.result = r;
    log(message);
    await host.loadAll(); host.render();
    return;
  }
}

if (typeof document !== "undefined") document.addEventListener("click", async e => {
  const b = e.target.closest?.("[data-pen-act]"); if (!b || !host) return;
  const a = b.dataset.penAct;
  if (a === "import") runImport();
  else if (a === "importKnown") runImport(ui.known);
  else if (a === "liveKnown") liveStart(ui.known);
  else if (a === "livePick") liveStart();
  else if (a === "liveStop") { liveStop("切断を押したので"); if (live.phase === "connecting") { ui.link?.fail(new Error("中止しました")); } }
  else if (a === "liveMode") liveMode(b.dataset.m);
  else if (a === "testClear") { live.strokes = []; refresh(); }
  else if (a === "calRecord") calRecord();
  else if (a === "calRedo") { live.captured = []; refresh(); }
  else if (a === "calPrev") { live.target = (live.target + CAL_LABELS.length - 1) % CAL_LABELS.length; live.captured = []; refresh(); }
  else if (a === "calNext") { live.target = (live.target + 1) % CAL_LABELS.length; live.captured = []; refresh(); }
  else if (a === "calGo") { live.target = +b.dataset.i; live.captured = []; refresh(); }
  else if (a === "calSave") calSave();
  else if (a === "setBeep") liveSet(5, [+b.dataset.v]);
  else if (a === "setPowerOff") { const m = +document.getElementById("penPowerOff")?.value; if (m) liveSet(2, le16(m)); }
  else if (a === "forget") { if (confirm("このペンを忘れますか（ペン本体のデータは変わりません）")) forgetPen(); }
  else if (a === "clear") runClear();
  else if (a === "clearKnown") runClear(ui.known);
  else if (a === "stop") { if (pinReject) { pinReject(new Error("やめました")); pinReject = pinResolve = null; } ui.link?.disconnect(); ui.link?.fail(new Error("中止しました")); }
  else if (a === "pin") {
    const pin = document.getElementById("penPin")?.value.trim() || "";
    if (!/^\d{4}$/.test(pin)) { host.toast?.("4 桁の数字を入れてください"); return; }
    const keep = !!document.getElementById("penPinKeep")?.checked;
    const r = pinResolve; pinResolve = pinReject = null; r?.({ pin, keep });
  }
  else if (a === "retry") {
    ui.error = ""; ui.phase = "saving"; refresh();
    try { await savePending(); ui.phase = "done"; } catch (x) { ui.phase = "error"; ui.error = "保存できません（控えは残っています）: " + x.message; }
    refresh();
  }
  else if (a === "drop") { if (confirm("このブラウザの控え（まだ保存していない受信分）を捨てますか。ペン本体のデータは残っています。")) { clearPending(); refresh(); } }
});
if (typeof document !== "undefined") document.addEventListener("change", e => {
  if (e.target?.matches?.("input[data-pen-autodel]")) { try { localStorage.setItem(AUTO_DELETE_KEY, e.target.checked ? "1" : "0"); } catch {} }
});
// 画面を書き換えても「ペンを空にする」の欄の開閉を保つ
if (typeof document !== "undefined") document.addEventListener("toggle", e => { if (e.target?.matches?.("details[data-pen-clear]")) ui.clearAsk = e.target.open; }, true);
if (typeof document !== "undefined") document.addEventListener("keydown", e => { if (e.key === "Enter" && e.target?.id === "penPin") document.querySelector('[data-pen-act="pin"]')?.click(); });

// ---------- つないだまま使う画面: 受信テスト・較正・ペンの設定 ----------
// 受信テストと較正はリアルタイム送信を頼む（このあいだに書いたものはペン本体に残らず、ライブラリにも入らない）。
// 書いたものを失わないよう、ページが裏に回ったとき・ほかのタブへ移ったとき・10 分書かなかったときは切断する
// （切断すれば、ペンはまた本体に残すようになる）。
const LIVE_IDLE_MS = 10 * 60 * 1000;
const CAL_PER_LABEL = 5;
const CAL_LABELS = [..."0123456789"];   // 記号は install で engine の SYMBOLS を足す
const live = { link: null, phase: "idle", mode: "test", strokes: [], captured: [], target: 0, samples: {}, error: "", timer: null, saved: "" };

function liveStop(reason) {
  if (!live.link) return;
  const link = live.link; live.link = null; live.phase = "idle";
  clearTimeout(live.timer);
  link.onEvent = null; link.disconnect();
  if (reason) log(`切断しました（${reason}）`);
  running = false; ui.link = null; refresh();
}
function liveTouch() { clearTimeout(live.timer); live.timer = setTimeout(() => liveStop("10 分書かなかったので"), LIVE_IDLE_MS); }

async function liveStart(known = null) {
  if (running) return;
  running = true;
  const link = new PenLink(log); live.link = link; ui.link = link;
  const connecting = link.connect(known);   // 選択画面は押した操作の中ですぐ開く
  live.phase = "connecting"; live.error = ""; live.saved = ""; refresh();
  try {
    const s = await connecting;
    try { localStorage.setItem(LAST_PEN_KEY, link.device.id); } catch {}
    if (known) setKnownFailed(false); else pickedHere = true;
    await authorize(link, s);
    link.onEvent = e => {
      if (e.type === "stroke") { liveTouch(); liveStroke(e.stroke); }
      else if (e.type === "disconnected" || e.type === "poweroff") { if (live.link === link) { live.link = null; live.phase = "idle"; running = false; ui.link = null; log(e.type === "poweroff" ? "ペンの電源が切れました" : "ペンとの接続が切れました"); refresh(); } }
    };
    live.phase = "connected";
    if (live.mode !== "settings") await liveRealtime();
    liveTouch();
  } catch (e) {
    link.disconnect(); live.link = null; live.phase = "idle"; running = false; ui.link = null;
    if (known && !pickedHere) setKnownFailed(true);
    live.error = describeError(e); log("中断: " + live.error);
  }
  refresh();
}
async function liveRealtime() {
  const link = live.link;
  if (!link || link.realtime) return;
  await link.requestRealtime();
  log("リアルタイム送信を頼みました（切断するまで、書いたものはペン本体に残りません）");
}
async function liveMode(m) {
  live.mode = m; refresh();
  if (m !== "settings" && live.link) { try { await liveRealtime(); } catch (e) { live.error = describeError(e); } refresh(); }
}
function liveStroke(s) {
  if (live.mode === "calib") live.captured.push(s);
  else live.strokes.push(s);
  if (live.strokes.length > 400) live.strokes.splice(0, live.strokes.length - 400);
  refresh();
}

// --- 受信テスト（PenTestView.swift）: 抜けは「45 ms 以上空いて 0.5 セル以上飛んだ」か「2 セル以上飛んだ」 ---
const isJump = (s, i) => {
  if (i + 1 >= s.x.length) return false;
  const d = Math.hypot(s.x[i + 1] - s.x[i], s.y[i + 1] - s.y[i]), dt = s.time[i + 1] - s.time[i];
  return (dt >= 45 && d > 0.5) || d > 2;
};
function gaps(s) {
  let jumps = 0, maxStep = 0, maxDt = 0;
  for (let i = 1; i < s.x.length; i++) {
    const d = Math.hypot(s.x[i] - s.x[i - 1], s.y[i] - s.y[i - 1]), dt = s.time[i] - s.time[i - 1];
    maxStep = Math.max(maxStep, d); maxDt = Math.max(maxDt, dt);
    if ((dt >= 45 && d > 0.5) || d > 2) jumps++;
  }
  return { jumps, maxStep, maxDt };
}
const n2 = v => v.toFixed(2);
const pageKey = p => p ? `${p.section}.${p.owner}.${p.book}.${p.page}` : "?";
function strokesSvg(list, w = 640, h = 260) {
  const xs = list.flatMap(s => s.x), ys = list.flatMap(s => s.y);
  if (!xs.length) return "";
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const k = Math.min((w - 16) / Math.max(maxX - minX, 1), (h - 16) / Math.max(maxY - minY, 1));
  const P = (x, y) => `${(8 + (x - minX) * k).toFixed(1)},${(8 + (y - minY) * k).toFixed(1)}`;
  let body = "";
  for (const s of list) {
    if (s.x.length === 1) { body += `<circle cx="${P(s.x[0], s.y[0]).split(",")[0]}" cy="${P(s.x[0], s.y[0]).split(",")[1]}" r="1.5" fill="currentColor"/>`; continue; }
    let pts = [P(s.x[0], s.y[0])];
    for (let i = 0; i + 1 < s.x.length; i++) {
      if (isJump(s, i)) {
        if (pts.length > 1) body += `<polyline points="${pts.join(" ")}" fill="none" stroke="currentColor" stroke-width="1"/>`;
        body += `<line x1="${P(s.x[i], s.y[i]).replace(",", '" y1="')}" x2="${P(s.x[i + 1], s.y[i + 1]).replace(",", '" y2="')}" stroke="#d33" stroke-width="2"/>`;
        pts = [P(s.x[i + 1], s.y[i + 1])];
      } else pts.push(P(s.x[i + 1], s.y[i + 1]));
    }
    if (pts.length > 1) body += `<polyline points="${pts.join(" ")}" fill="none" stroke="currentColor" stroke-width="1"/>`;
  }
  return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:${w}px;height:auto;background:var(--card);border-radius:8px">${body}</svg>`;
}
function testView() {
  if (!live.strokes.length) return live.link ? `<p class="mute">ペンで書いてください。</p>` : "";
  let h = `<div class="bar"><button data-pen-act="testClear">消去</button></div>`;
  const order = [];
  for (const s of live.strokes) { const k = pageKey(s.page); if (!order.includes(k)) order.push(k); }
  for (const key of order.reverse()) {
    const list = live.strokes.filter(s => pageKey(s.page) === key), p = list[0].page;
    const bad = list.some(misread);
    h += `<h3 style="font-size:15px;margin:14px 0 4px">${p ? `section ${p.section}・owner ${p.owner}・book ${p.book}・page ${p.page}` : "ページ不明"}${bad ? "（読み誤り・取り込まない）" : ""}</h3>`;
    h += strokesSvg(list);
    const xs = list.flatMap(s => s.x), ys = list.flatMap(s => s.y);
    h += `<div class="mute" style="font-size:13px">範囲 x ${n2(Math.min(...xs))}–${n2(Math.max(...xs))}、y ${n2(Math.min(...ys))}–${n2(Math.max(...ys))}</div>`;
    for (const s of list.slice(-12).reverse()) {
      const g = gaps(s), c = s.x.length;
      h += `<div style="font-size:13px;font-variant-numeric:tabular-nums">始点 (${n2(s.x[0])}, ${n2(s.y[0])}) 終点 (${n2(s.x[c - 1])}, ${n2(s.y[c - 1])}) ${c} 点・`
        + `<span class="${g.jumps ? "warn" : "mute"}">最大の間隔 ${n2(g.maxStep)} セル / ${g.maxDt} ms${g.jumps ? `・抜け ${g.jumps} か所` : ""}</span></div>`;
    }
  }
  return h;
}

// --- 較正（CalibrationView.swift）: 表示した文字を横に何回か書いて「記録」。桁ごとに切り分けて見本にする ---
const calCount = i => (live.samples[CAL_LABELS[i]] || []).length;
const calTotal = () => Object.values(live.samples).reduce((a, l) => a + l.length, 0);
const calPoints = () => live.captured.map(s => s.x.map((x, i) => ({ x, y: s.y[i] })));
function calGroups() { return host?.E?.segmentIndices ? host.E.segmentIndices(calPoints()) : []; }
function calRecord() {
  const pts = calPoints(), label = CAL_LABELS[live.target];
  for (const g of calGroups()) (live.samples[label] ||= []).push({ label, strokes: g.map(k => pts[k].map(p => [p.x, p.y])), userSample: true });
  live.captured = []; live.saved = "";
  if (calCount(live.target) >= CAL_PER_LABEL) live.target = (live.target + 1) % CAL_LABELS.length;
  refresh();
}
function calView() {
  const label = CAL_LABELS[live.target], groups = live.captured.length ? calGroups().length : 0;
  let h = `<p class="mute">下の文字を信号ゾーンと同じ大きさで横に何回か書き、「記録」を押します。</p>`;
  h += `<div class="status" style="display:flex;gap:18px;align-items:center"><div style="font-size:64px;line-height:1;min-width:70px">${escH(label)}</div>`
    + `<div><div>${calCount(live.target)} / ${CAL_PER_LABEL} 回</div><div class="mute" style="font-size:13px">${live.captured.length ? `${groups} 文字分を受信` : "まだ書かれていません"}</div></div></div>`;
  if (live.captured.length) h += strokesSvg(live.captured, 640, 140);
  h += `<div class="bar" style="margin:8px 0"><button class="primary" data-pen-act="calRecord" ${live.captured.length ? "" : "disabled"}>記録</button> <button data-pen-act="calRedo" ${live.captured.length ? "" : "disabled"}>書き直す</button> `
    + `<button data-pen-act="calPrev">前の文字</button> <button data-pen-act="calNext">次の文字</button></div>`;
  h += `<div style="display:flex;flex-wrap:wrap;gap:4px;margin:6px 0">` + CAL_LABELS.map((l, i) =>
    `<button data-pen-act="calGo" data-i="${i}" style="min-width:42px;${i === live.target ? "outline:2px solid var(--acc)" : ""}">${escH(l)}<br><span class="${calCount(i) >= CAL_PER_LABEL ? "" : "mute"}" style="font-size:12px">${calCount(i)}</span></button>`).join("") + `</div>`;
  h += `<div class="bar"><button class="primary" data-pen-act="calSave" ${calTotal() && !live.saving ? "" : "disabled"}>${live.saving ? "保存中…" : `保存（${calTotal()} 件）`}</button>${live.saved ? ` <span class="mute">${escH(live.saved)}</span>` : ""}</div>`;
  return h;
}
/** 見本を config/digit-templates.json に足し、編成し直して 1 つのコミットで保存する（アプリの saveTemplates と同じ） */
async function calSave() {
  const fresh = Object.values(live.samples).flat();
  if (!fresh.length || live.saving) return;
  live.saving = true; live.error = ""; refresh();
  const { L, E, api, repoPath, nfc } = host, branch = host.branch || "main";
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      await host.loadAll(true);
      const templates = { ...(L.templates || { version: 1 }), templates: [...(L.templates?.templates || []), ...fresh] };
      const files = [[L.files.get(nfc("config/digit-templates.json"))?.path || "config/digit-templates.json", E.appleJSON(templates)]];
      let summary = "";
      try {
        const raws = host.confirmedRawList ? host.confirmedRawList(L.rawList || [], L.corr?.items || []) : (L.rawList || []);
        const res = E.organize({ raws, corrections: L.corr, pins: L.pins, settings: L.settings, templates, recognitionCache: host.recCache });
        const keep = new Set(); let changed = 0;
        for (const { path, manifest } of res.notes) {
          const p = nfc(path + "/manifest.json"); keep.add(p);
          const b = L.base.get(manifest.id);
          if (b && nfc(b.path) === p && E.canonJSON(b.m) === E.canonJSON(manifest)) continue;
          files.push([L.files.get(p)?.path || p, E.appleJSON(manifest)]); changed++;
        }
        for (const b of L.base.values()) if (!keep.has(nfc(b.path))) { files.push([b.path, null]); changed++; }
        if (changed) { const rep = E.buildReport([...L.base.values()].map(b => b.m), res, new Date()); files.push([`reports/${rep.id}.json`, E.appleJSON(rep.json)]); }
        summary = `、ノート ${changed} 件を整理し直し`;
      } catch (e) { summary = "（編成し直せなかったので見本だけ保存）"; }
      const message = `数字と記号の見本 ${fresh.length} 件を較正${summary}（ブラウザ）`;
      const tree = await api(repoPath(`/git/trees`), { method: "POST", body: JSON.stringify({ base_tree: L.head.tree,
        tree: files.map(([path, text]) => text === null ? { path, mode: "100644", type: "blob", sha: null } : { path, mode: "100644", type: "blob", content: text }) }) });
      const commit = await api(repoPath(`/git/commits`), { method: "POST", body: JSON.stringify({ message, tree: tree.sha, parents: [L.head.sha] }) });
      try { await api(repoPath(`/git/refs/heads/${branch}`), { method: "PATCH", body: JSON.stringify({ sha: commit.sha, force: false }) }); }
      catch (e) { if ((e.status === 422 || e.status === 409) && attempt < 2) continue; throw e; }
      live.samples = {}; live.saved = `保存しました（${fresh.length} 件）`; log(message);
      await host.loadAll();
      break;
    }
  } catch (e) { live.error = "見本を保存できませんでした（記録した見本は残っています）: " + describeError(e); }
  live.saving = false; refresh();
}

// --- ペンの設定（アプリの「ペン」の設定と同じ: ペンの音。ほかに自動で電源が切れるまでの時間） ---
const POWER_OFF_CHOICES = [5, 10, 20, 30, 60];
function settingsView() {
  const s = live.link?.setting;
  if (!s) return "";
  let h = `<table style="font-size:14px"><tr><td class="mute">ペン</td><td>${escH(live.link.version?.deviceName || live.link.device?.name || "")}（ファームウェア ${escH(live.link.version?.firmware || "?")}）</td></tr>`
    + `<tr><td class="mute">電池</td><td>${s.battery}%${s.charging ? "（充電中）" : ""}</td></tr>`
    + `<tr><td class="mute">メモリ</td><td>${s.memoryUsed}% 使用</td></tr>`
    + `<tr><td class="mute">ペン本体への保存</td><td>${s.offlineSave ? "オン" : "オフ"}</td></tr>`
    + `<tr><td class="mute">PIN</td><td>${s.lock ? "あり" : "なし"}</td></tr>`
    + `<tr><td class="mute">ペンの音</td><td>${s.beep === 1 ? "オン" : s.beep === 0 ? "オフ" : "?"} <button data-pen-act="setBeep" data-v="${s.beep === 1 ? 0 : 1}" ${live.busy ? "disabled" : ""}>${s.beep === 1 ? "消す" : "鳴らす"}</button></td></tr>`
    + `<tr><td class="mute">自動で電源が切れるまで</td><td>${s.autoPowerOff} 分 <select id="penPowerOff" ${live.busy ? "disabled" : ""}>${POWER_OFF_CHOICES.map(m => `<option value="${m}" ${m === s.autoPowerOff ? "selected" : ""}>${m} 分</option>`).join("")}</select> <button data-pen-act="setPowerOff" ${live.busy ? "disabled" : ""}>変える</button></td></tr></table>`;
  return h;
}
async function liveSet(type, value) {
  if (!live.link || live.busy) return;
  live.busy = true; live.error = ""; refresh();
  try { await live.link.setPenState(type, value); log("ペンの設定を変えました"); }
  catch (e) { live.error = describeError(e); }
  live.busy = false; refresh();
}
function forgetPen() {
  const id = ui.known?.id;
  try { localStorage.removeItem(LAST_PEN_KEY); localStorage.removeItem(KNOWN_FAILED_KEY); } catch {}
  if (id) setPin(id, null);
  try { ui.known?.forget?.(); } catch {}
  ui.known = null; log("このペンを忘れました（次は選択画面から選びます）"); refresh();
}

function liveView(busy) {
  const on = !!live.link && live.phase === "connected";
  let h = `<h2 style="margin-top:28px">受信テスト・較正・ペンの設定</h2>`;
  h += `<div class="bar" style="margin:6px 0">` + [["test", "受信テスト"], ["calib", "数字と記号の較正"], ["settings", "ペンの設定"]].map(([m, l]) =>
    `<button data-pen-act="liveMode" data-m="${m}" class="${live.mode === m ? "primary" : ""}">${l}</button>`).join(" ") + `</div>`;
  if (live.mode !== "settings") h += `<p class="warn" style="font-size:13px">つないでいる間に書いたものはペンに残りません。ノートは切断してから書いてください。</p>`;
  if (on) h += `<p><b>つながっています</b>（${escH(live.link.device?.name || "")}） <button data-pen-act="liveStop">切断</button></p>`;
  else if (live.phase === "connecting") h += `<p><b>ペンにつないでいます…</b> <button data-pen-act="liveStop">中止</button></p>`;
  else if (ui.known && knownFirst()) h += `<div class="bar"><button class="primary" data-pen-act="liveKnown" ${busy ? "disabled" : ""}>つなぐ（${escH(ui.known.name || "前のペン")}）</button> <button data-pen-act="livePick" ${busy ? "disabled" : ""}>ペンを選び直す</button></div>`;
  else h += `<div class="bar"><button class="primary" data-pen-act="livePick" ${busy ? "disabled" : ""}>ペンを選んでつなぐ</button></div>`;
  if (live.error) h += `<p class="warn">${escH(live.error)}</p>`;
  h += live.mode === "test" ? testView() : live.mode === "calib" ? calView() : settingsView();
  if (live.mode === "settings" && ui.known && !on) h += `<p><button class="danger" data-pen-act="forget">このペンを忘れる</button></p>`;
  return h;
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") liveStop("ページが裏に回ったので"); });
  // ほかのタブへ移ったら切断する（画面の書き換えのたびに確かめる）
  setInterval(() => { if (live.link && host?.currentTab?.() !== "pen") liveStop("ほかのタブへ移ったので"); }, 1000);
}

const supported = PenLink.supported();
/** penarchive.html から呼ぶ。タブ「ペン」は penarchive.html の TABS 表が supported のときだけ出す */
function install(h) {
  host = h;
  for (const sym of h?.E?.SYMBOLS || []) if (!CAL_LABELS.includes(sym)) CAL_LABELS.push(sym);
  if (!supported) return false;
  navigator.bluetooth.getAvailability?.().then(v => { ui.available = !!v; refresh(); }).catch(() => {});
  findKnown();
  return true;
}
function render(v) { v.innerHTML = view(); }

const api = { supported, install, render, PenLink, Deframer, frame, req, parseVersion, parseSetting, parseNoteList, parseOfflineHeader, parseOfflineStrokes,
  makeStroke, ingest, encodeRaw, nearDuplicate, StableHasher, penBook };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenArchivePen = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
