// PenArchive: ライブラリの暗号化（試験的。既定ではオフ）
//
// 設計は scripts/penarchive-vault/DESIGN.md。要点:
// - ライブラリの直下に vault.json（平文）があるときだけ働く。ないときは何もしない（今までと同じ動作）。
// - 鍵: 32 バイトの乱数（主鍵）を作り、パスフレーズ（と回復コード）から PBKDF2-SHA256 で作った鍵で包んで vault.json に置く。
//   主鍵から HKDF で、中身を暗号化する AES-256-GCM の鍵を作る。パスフレーズと主鍵はどこにも保存しない（メモリにだけ持つ）。
//   求めがあれば、HKDF で作った鍵（取り出せない CryptoKey）をこの端末の IndexedDB に置き、次からパスフレーズを聞かない（rememberSession）。
// - 各ファイルは「封筒」（1 行の JSON）にして置く。付加データ（AAD）にライブラリでのパスを入れるので、
//   別のパスへ移したり入れ替えたりしたファイルは復号できない。
// - GitHub に書く直前（guardWrite）で、木（tree）に入れる中身をすべて暗号化し、コミットのメッセージを中立のものにする。
//   暗号化していない中身を書こうとする経路（blob の直接作成・Contents API など）は止める。
//
// ブラウザ（<script src>）でも Node 18 以降（require。試験用）でも動く。WebCrypto（crypto.subtle）だけを使う。
(function (root) {
"use strict";

const VAULT_FILE = "vault.json";
const FORMAT = "penarchive-vault";
const ENVELOPE_KEY = "penarchive-encrypted";
const VERSION = 1;
const DEFAULT_ITERATIONS = 600000;   // OWASP Password Storage Cheat Sheet の PBKDF2-HMAC-SHA256 の推奨値
const MIN_ITERATIONS = 100000;       // これ未満の vault.json は受け付けない（書き換えて弱くする攻撃を防ぐ）
const MAX_ITERATIONS = 10000000;
const MIN_PASSPHRASE = 12;
const NEUTRAL_MESSAGE = "PenArchive: 更新（暗号化したライブラリ）";
const ENVELOPE_PREFIX = `{"${ENVELOPE_KEY}":`;
// 暗号化したライブラリでも平文で置くもの（DESIGN.md「漏れる情報」）。暗号を解かずに、宣言の読みの精度や不具合を調べ、訂正を直せるようにするため。
// - 宣言の欄の筆跡の書き出し commands/<取り込み>.json
// - 訂正 corrections.json（ページの扱い・題名・メモも含めて丸ごと）
// 書くときは中身の形も確かめる（ほかのファイルを取り違えて平文で書かないように）
const COMMANDS_FORMAT = "penarchive-commands";
const CORRECTIONS_FILE = "corrections.json";
const plainPath = p => { const q = nfc(p); return q === CORRECTIONS_FILE || /^commands\/[^/]+\.json$/.test(q); };
function checkPlainContent(path, text) {
  let o = null;
  try { o = JSON.parse(text); } catch {}
  const ok = nfc(path) === CORRECTIONS_FILE
    ? !!o && typeof o === "object" && !Array.isArray(o) && Array.isArray(o.items)
    : !!o && o.format === COMMANDS_FORMAT && Array.isArray(o.commands);
  if (!ok) throw new VaultError("plaintext", `${path} は平文で置く形（${nfc(path) === CORRECTIONS_FILE ? "訂正" : "宣言の筆跡の書き出し"}）ではないので、平文では書きません`);
}

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });
function subtle() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) throw new Error("このブラウザでは暗号化（WebCrypto）が使えません。https か localhost で開いてください。");
  return c.subtle;
}
const rand = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
const nfc = s => String(s).normalize("NFC");
const hex = u => [...u].map(b => b.toString(16).padStart(2, "0")).join("");

function b64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new VaultError("format", "base64 ではありません");
  const bin = atob(s), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

class VaultError extends Error {
  constructor(code, message) { super(message); this.name = "VaultError"; this.code = code; }
}

// ---------- パスフレーズ・回復コード ----------
// 全角・半角の違いで鍵が変わらないように NFKC にそろえる（前後の空白は落とす）
const normPassphrase = s => String(s).normalize("NFKC").trim();
// 回復コード: 20 バイトの乱数を Crockford の base32 で 32 文字（4 文字ずつ - で区切る）。160 bit
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function newRecoveryCode() {
  const u = rand(20); let bits = 0, acc = 0, out = "";
  for (const b of u) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { out += B32[(acc >>> (bits - 5)) & 31]; bits -= 5; } }
  return out.match(/.{4}/g).join("-");
}
// 書き写しの誤りに寛容にする（小文字・空白・区切り・O/I/L の読み違え）
function normRecovery(s) {
  const t = String(s).normalize("NFKC").toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{32}$/.test(t) ? t : null;
}
const looksLikeRecovery = s => normRecovery(s) !== null;

// ---------- 鍵 ----------
async function kekFrom(secret, kdf) {
  if (!kdf || kdf.name !== "PBKDF2" || kdf.hash !== "SHA-256") throw new VaultError("format", "vault.json の鍵の作り方が分かりません");
  if (!Number.isInteger(kdf.iterations) || kdf.iterations < MIN_ITERATIONS || kdf.iterations > MAX_ITERATIONS)
    throw new VaultError("format", `vault.json の繰り返し回数（${kdf.iterations}）が範囲外です`);
  const pw = await subtle().importKey("raw", te.encode(secret), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: unb64(kdf.salt), iterations: kdf.iterations },
    pw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
const slotAAD = (keyId, kind) => te.encode(`penarchive-vault/v${VERSION}/slot\n${keyId}\n${kind}`);
const secretFor = (kind, s) => kind === "recovery" ? normRecovery(s) : normPassphrase(s);

async function makeSlot(kind, secret, master, keyId, iterations) {
  const s = secretFor(kind, secret);
  if (s === null) throw new VaultError("weak", "回復コードの形が違います");
  const kdf = { name: "PBKDF2", hash: "SHA-256", iterations, salt: b64(rand(16)) };
  const kek = await kekFrom(s, kdf);
  const iv = rand(12);
  const wrapped = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: slotAAD(keyId, kind) }, kek, master));
  return { kind, kdf, iv: b64(iv), wrapped: b64(wrapped) };
}
async function openSlot(slot, secret, keyId) {
  const s = secretFor(slot.kind, secret);
  if (s === null) return null;
  const kek = await kekFrom(s, slot.kdf);
  try {
    const m = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: unb64(slot.iv), additionalData: slotAAD(keyId, slot.kind) }, kek, unb64(slot.wrapped)));
    return m.length === 32 ? m : null;
  } catch { return null; }
}
async function sessionFrom(master, file) {
  const base = await subtle().importKey("raw", master, "HKDF", false, ["deriveKey"]);
  const info = s => te.encode(`penarchive/v${VERSION}/${s}`);
  const salt = te.encode(file.keyId);
  const dataKey = await subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: info("data") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  // 名前（パス）を隠すときに使う鍵（第 2 段階。今はまだ使わない）
  const nameKey = await subtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: info("name") }, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
  return Object.freeze({ keyId: file.keyId, dataKey, nameKey, requireEncrypted: file.requireEncrypted === true });
}

// ---------- vault.json ----------
function checkPassphrase(p) {
  const s = normPassphrase(p ?? "");
  if ([...s].length < MIN_PASSPHRASE) throw new VaultError("weak", `パスフレーズは ${MIN_PASSPHRASE} 文字以上にしてください`);
  return s;
}
/** 新しい vault.json を作る。{ file, session, recoveryCode }。recoveryCode は一度だけ見せて、どこにも保存しない */
async function createVault({ passphrase, recovery = true, iterations = DEFAULT_ITERATIONS, now = new Date() } = {}) {
  checkPassphrase(passphrase);
  const master = rand(32), keyId = hex(rand(8));
  const recoveryCode = recovery ? newRecoveryCode() : null;
  const slots = [await makeSlot("passphrase", passphrase, master, keyId, iterations)];
  if (recoveryCode) slots.push(await makeSlot("recovery", recoveryCode, master, keyId, iterations));
  const file = {
    format: FORMAT, version: VERSION,
    notice: "このライブラリの中身は暗号化してあります。この vault.json を消したり書き換えたりすると、中身を読めなくなります。",
    keyId, cipher: "AES-256-GCM", created: new Date(Math.floor(+now / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z"),
    requireEncrypted: false, slots,
  };
  const session = await sessionFrom(master, file);
  master.fill(0);
  return { file, session, recoveryCode };
}
function parseVaultFile(text) {
  let f;
  try { f = typeof text === "string" ? JSON.parse(text) : text; } catch { throw new VaultError("format", "vault.json を読めません"); }
  if (!f || f.format !== FORMAT) throw new VaultError("format", "vault.json の形式が違います");
  if (f.version !== VERSION) throw new VaultError("format", `vault.json の版（${f.version}）に対応していません。ページを新しくしてください`);
  if (typeof f.keyId !== "string" || !/^[0-9a-f]{16}$/.test(f.keyId)) throw new VaultError("format", "vault.json の keyId が不正です");
  if (!Array.isArray(f.slots) || !f.slots.length) throw new VaultError("format", "vault.json に鍵がありません");
  return f;
}
async function unwrapMaster(file, secret) {
  const f = parseVaultFile(file);
  // 回復コードの形なら回復コードの鍵から試す（PBKDF2 は 1 回ごとに時間がかかる）
  const first = looksLikeRecovery(secret) ? "recovery" : "passphrase";
  const order = [...f.slots].sort((a, b) => (a.kind === first ? 0 : 1) - (b.kind === first ? 0 : 1));
  for (const slot of order) { const m = await openSlot(slot, secret, f.keyId); if (m) return { f, master: m }; }
  throw new VaultError("wrong-secret", "パスフレーズ（または回復コード）が違います");
}
/** パスフレーズか回復コードで開く。返す session は鍵（取り出せない CryptoKey）だけを持つ */
async function unlock(file, secret) {
  const { f, master } = await unwrapMaster(file, secret);
  try { return await sessionFrom(master, f); } finally { master.fill(0); }
}
/** パスフレーズを変える・回復コードを作り直す。中身は暗号化し直さなくてよい（主鍵は同じ）。{ file, recoveryCode } */
async function rewrap(file, secret, { passphrase = null, recovery = false, iterations = DEFAULT_ITERATIONS } = {}) {
  const { f, master } = await unwrapMaster(file, secret);
  try {
    let slots = f.slots.slice(), recoveryCode = null;
    if (passphrase != null) {
      checkPassphrase(passphrase);
      slots = slots.filter(s => s.kind !== "passphrase");
      slots.unshift(await makeSlot("passphrase", passphrase, master, f.keyId, iterations));
    }
    if (recovery) {
      recoveryCode = newRecoveryCode();
      slots = slots.filter(s => s.kind !== "recovery");
      slots.push(await makeSlot("recovery", recoveryCode, master, f.keyId, iterations));
    }
    return { file: { ...f, slots }, recoveryCode };
  } finally { master.fill(0); }
}

// ---------- この端末に鍵を置く（IndexedDB） ----------
// 置くのは sessionFrom で作った CryptoKey（extractable: false）だけ。パスフレーズ・主鍵・鍵のバイト列は置かない。
// CryptoKey は構造化複製で IndexedDB に入るが、exportKey では取り出せない（このページの中で使えるだけ）。
// 脅威モデル（DESIGN.md §2）: GitHub 側から中身が漏れないことを守る。この端末そのもの（盗まれた・乗っ取られた）は守らない。
const KEYSTORE_DB = "penarchive-vault-keys", KEYSTORE = "keys";
const repoKey = repo => String(repo || "").trim().toLowerCase();
function keystore(mode, fn) {
  return new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB;
    if (!idb) return reject(new VaultError("no-store", "この端末には鍵を置けません（IndexedDB がない）"));
    const rq = idb.open(KEYSTORE_DB, 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore(KEYSTORE);
    rq.onerror = () => reject(rq.error);
    rq.onsuccess = () => {
      const db = rq.result;
      try {
        const tx = db.transaction(KEYSTORE, mode), r = fn(tx.objectStore(KEYSTORE));
        tx.oncomplete = () => { db.close(); resolve(r && "result" in r ? r.result : undefined); };
        tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
      } catch (e) { db.close(); reject(e); }
    };
  });
}
const usableKey = (k, alg, uses) => typeof CryptoKey !== "undefined" && k instanceof CryptoKey && k.extractable === false
  && k.algorithm?.name === alg && uses.every(u => k.usages.includes(u));
/** 開いた鍵をこの端末に置く。repo ごとに 1 つ。置けなければ投げる（呼ぶ側は無視してよい） */
async function rememberSession(repo, session) {
  if (!session || !usableKey(session.dataKey, "AES-GCM", ["encrypt", "decrypt"]) || !usableKey(session.nameKey, "HMAC", ["sign"]))
    throw new VaultError("format", "置ける鍵ではありません");
  const rec = { keyId: session.keyId, dataKey: session.dataKey, nameKey: session.nameKey, saved: new Date().toISOString() };
  await keystore("readwrite", s => s.put(rec, repoKey(repo)));
}
/** この端末に置いた鍵の情報（{ keyId, saved }）。なければ null */
async function rememberedInfo(repo) {
  try { const r = await keystore("readonly", s => s.get(repoKey(repo))); return r ? { keyId: r.keyId, saved: r.saved } : null; } catch { return null; }
}
/** この端末に置いた鍵で開く。ない・vault.json の鍵と違う・使えないときは null（そのときはパスフレーズを聞く） */
async function recallSession(repo, file) {
  let r;
  try { r = await keystore("readonly", s => s.get(repoKey(repo))); } catch { return null; }
  if (!r) return null;
  const f = parseVaultFile(file);
  if (r.keyId !== f.keyId || !usableKey(r.dataKey, "AES-GCM", ["encrypt", "decrypt"]) || !usableKey(r.nameKey, "HMAC", ["sign"])) {
    await forgetSession(repo); return null;
  }
  return Object.freeze({ keyId: f.keyId, dataKey: r.dataKey, nameKey: r.nameKey, requireEncrypted: f.requireEncrypted === true, remembered: true });
}
/** この端末に置いた鍵を消す */
async function forgetSession(repo) {
  try { await keystore("readwrite", s => s.delete(repoKey(repo))); } catch {}
}

// ---------- 封筒（1 ファイル） ----------
const fileAAD = (keyId, type, path) => te.encode(`penarchive/v${VERSION}/file\n${keyId}\n${type}\n${nfc(path)}`);
/** 文字列（JSON など）か Uint8Array（PDF など）を、ライブラリでのパス path に置く封筒の文字列にする */
async function seal(session, path, data) {
  if (!session) throw new VaultError("locked", "ライブラリの鍵が開いていません");
  const type = typeof data === "string" ? "text" : "bytes";
  const pt = type === "text" ? te.encode(data) : data;
  if (!(pt instanceof Uint8Array)) throw new TypeError("seal: 文字列か Uint8Array を渡してください");
  const iv = rand(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: fileAAD(session.keyId, type, path) }, session.dataKey, pt));
  // キーの順は固定（ENVELOPE_PREFIX で見分ける）
  return `{"${ENVELOPE_KEY}":${VERSION},"key":${JSON.stringify(session.keyId)},"type":"${type}","iv":"${b64(iv)}","data":"${b64(ct)}"}\n`;
}
const isEnvelopeText = t => typeof t === "string" && t.startsWith(ENVELOPE_PREFIX);
const PREFIX_BYTES = te.encode(ENVELOPE_PREFIX);
const isEnvelopeBytes = u => u instanceof Uint8Array && u.length >= PREFIX_BYTES.length && PREFIX_BYTES.every((b, i) => u[i] === b);
function parseEnvelope(text) {
  let e;
  try { e = JSON.parse(text); } catch { throw new VaultError("format", "暗号化したファイルが壊れています"); }
  if (!e || e[ENVELOPE_KEY] !== VERSION || (e.type !== "text" && e.type !== "bytes") || typeof e.key !== "string")
    throw new VaultError("format", "暗号化したファイルの形式が違います");
  return e;
}
/** 封筒を開く。文字列なら string、バイト列なら Uint8Array を返す */
async function open(session, path, text) {
  if (!session) throw new VaultError("locked", "ライブラリの鍵が開いていません");
  const e = parseEnvelope(text);
  if (e.key !== session.keyId) throw new VaultError("other-key", `${path}: 別の鍵で暗号化されています`);
  let pt;
  try { pt = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: unb64(e.iv), additionalData: fileAAD(e.key, e.type, path) }, session.dataKey, unb64(e.data))); }
  catch (x) { if (x instanceof VaultError) throw x; throw new VaultError("tampered", `${path}: 復号できません（壊れているか、別のパスから移されたファイルです）`); }
  return e.type === "text" ? td.decode(pt) : pt;
}
/**
 * GitHub から読んだ文字列を、ページが使う平文にする。
 * vault（{ file, session }）がないライブラリでは、そのまま返す（ただし封筒が見つかったら止める）。
 */
async function readText(vault, path, text) {
  if (!vault || !vault.file) {
    if (isEnvelopeText(text)) throw new VaultError("no-vault", `${path} は暗号化してありますが、vault.json がありません`);
    return text;
  }
  if (nfc(path) === VAULT_FILE) return text;
  if (!isEnvelopeText(text) && plainPath(path)) return text;
  if (!isEnvelopeText(text)) {
    if (vault.file.requireEncrypted === true) throw new VaultError("plaintext", `${path} が暗号化されていません（移行の済んだライブラリでは受け付けません）`);
    return text;   // 移行の途中: まだ暗号化していない古いファイル
  }
  const v = await open(vault.session, path, text);
  if (typeof v !== "string") throw new VaultError("format", `${path} は文字のファイルではありません`);
  return v;
}
async function readBytes(vault, path, bytes) {
  if (!isEnvelopeBytes(bytes)) {
    if (vault && vault.file && vault.file.requireEncrypted === true) throw new VaultError("plaintext", `${path} が暗号化されていません`);
    return bytes;
  }
  if (!vault || !vault.file) throw new VaultError("no-vault", `${path} は暗号化してありますが、vault.json がありません`);
  const v = await open(vault.session, path, td.decode(bytes));
  return typeof v === "string" ? te.encode(v) : v;
}

// ---------- 書き込みの見張り ----------
// api（GitHub の REST）に渡す直前に呼ぶ。vault のあるライブラリでは:
// - POST …/git/trees: content を持つ項目をすべて封筒にする（vault.json と、同じ鍵・同じパスで封じた封筒はそのまま）
// - POST …/git/commits: メッセージを中立のものにする（件数・名前・日付を出さない）
// - POST …/git/blobs: 封筒でなければ止める（パスが分からないので、ここでは暗号化しない）
// - PATCH …/git/refs/…: そのまま
// - それ以外の書き込み（Contents API など）: 止める
async function guardWrite(vault, apiPath, opts = {}) {
  const method = String(opts.method || "GET").toUpperCase();
  if (!vault || !vault.file || method === "GET" || method === "HEAD") return opts;
  if (!vault.session) throw new VaultError("locked", "ライブラリの鍵が開いていないので書き込めません");
  const p = String(apiPath).split("?")[0];
  const body = opts.body ? JSON.parse(opts.body) : {};
  if (method === "POST" && /\/git\/trees$/.test(p)) {
    const tree = [];
    for (const e of body.tree || []) {
      if (typeof e.content !== "string") { tree.push(e); continue; }
      if (nfc(e.path) === VAULT_FILE) { parseVaultFile(e.content); tree.push(e); continue; }
      if (plainPath(e.path) && !isEnvelopeText(e.content)) { checkPlainContent(e.path, e.content); tree.push(e); continue; }
      if (isEnvelopeText(e.content)) {
        await open(vault.session, e.path, e.content);   // 同じ鍵・同じパスで封じたものか確かめる（違えば例外）
        tree.push(e); continue;
      }
      tree.push({ ...e, content: await seal(vault.session, e.path, e.content) });
    }
    return { ...opts, body: JSON.stringify({ ...body, tree }) };
  }
  if (method === "POST" && /\/git\/commits$/.test(p)) return { ...opts, body: JSON.stringify({ ...body, message: NEUTRAL_MESSAGE }) };
  if (method === "POST" && /\/git\/blobs$/.test(p)) {
    const ok = body.encoding === "base64" ? isEnvelopeBytes(unb64(String(body.content || "").replace(/\s/g, ""))) : isEnvelopeText(body.content);
    if (!ok) throw new VaultError("plaintext", "暗号化していない中身を書こうとしたので止めました（blob）");
    return opts;
  }
  if (method === "PATCH" && /\/git\/refs\//.test(p)) return opts;
  throw new VaultError("plaintext", `暗号化したライブラリへの、想定していない書き込みを止めました（${method} ${p}）`);
}

// ---------- 移行（計画だけ。実行はページからはまだしない） ----------
// 暗号化しないで残すもの: vault.json、ドットで始まるもの（.gitattributes・.github/ など）、直下の README.md、宣言の筆跡（commands/）、訂正（corrections.json）
const keepPlain = p => { const q = nfc(p); return q === VAULT_FILE || plainPath(q) || q === "README.md" || q.split("/").some(s => s.startsWith(".")); };
/** files: [{ path, isEnvelope }]。暗号化し直すパスと、平文のまま残すパスを分ける */
function planMigration(files) {
  const encrypt = [], keep = [], done = [];
  for (const f of files) (keepPlain(f.path) ? keep : f.isEnvelope ? done : encrypt).push(f.path);
  return { encrypt, keep, done };
}
/**
 * 移行のコミットに入れる木の項目を作る。read(path) は平文（文字列か Uint8Array）を返す関数。
 * 最後に vault.json の requireEncrypted を true にする（以後、平文のファイルは読まない）。
 */
async function buildMigrationTree(vault, plan, read) {
  if (!vault || !vault.session) throw new VaultError("locked", "ライブラリの鍵が開いていません");
  const tree = [];
  for (const path of plan.encrypt) tree.push({ path, mode: "100644", type: "blob", content: await seal(vault.session, path, await read(path)) });
  tree.push({ path: VAULT_FILE, mode: "100644", type: "blob", content: JSON.stringify({ ...vault.file, requireEncrypted: true }, null, 2) + "\n" });
  return tree;
}

// ---------- 新しいリポジトリへ暗号化して移す ----------
// 古いリポジトリ（平文）はそのまま残し、新しい非公開リポジトリに、暗号化した木だけを 1 つのコミットで置く。
// Git の履歴に平文を持ち込まない（DESIGN.md §3 の (a)）。
// call(method, path, body) は移す先のリポジトリの REST（path は "/git/…" や "/contents/…"）を呼ぶ関数。
// 失敗した HTTP は status を持つ例外にする。files は [{ path, read }]（read() は平文の文字列か Uint8Array）。
const TARGET_ALLOWED = new Set(["README.md", ".gitignore", "LICENSE", VAULT_FILE]);   // 作ったばかりのリポジトリにありうるもの
const TREE_CHUNK_BYTES = 4 * 1024 * 1024;   // 木を作る 1 回の要求に入れる中身の上限（大きすぎる要求を避ける）
async function copyEncrypted({ files, call, passphrase, branch = "main", iterations = DEFAULT_ITERATIONS, onProgress = () => {} }) {
  checkPassphrase(passphrase);
  // 移す先の様子: 空（Git Data API が 409）か、作ったときの README などだけがあるか
  let parent = null, baseTree = null;
  try {
    const ref = await call("GET", `/git/ref/heads/${branch}`);
    parent = ref.object.sha;
    baseTree = (await call("GET", `/git/commits/${parent}`)).tree.sha;
    const t = await call("GET", `/git/trees/${baseTree}?recursive=1`);
    const extra = (t.tree || []).filter(e => e.type === "blob" && !TARGET_ALLOWED.has(nfc(e.path)));
    if (extra.length) throw new VaultError("target", `移す先のリポジトリが空ではありません（${extra.slice(0, 3).map(e => e.path).join(", ")} など）。新しく作ったリポジトリを指定してください`);
  } catch (e) {
    if (e instanceof VaultError) throw e;
    if (e.status !== 409 && e.status !== 404) throw e;
    parent = null;
  }
  const { file, session, recoveryCode } = await createVault({ passphrase, iterations });
  const strict = { ...file, requireEncrypted: true };
  const vaultText = JSON.stringify(strict, null, 2) + "\n";
  const vault = { file: strict, session };
  if (!parent) {
    // 空のリポジトリには Git Data API で書けないので、vault.json だけを Contents API で置いて始める
    const r = await call("PUT", `/contents/${VAULT_FILE}`, { message: NEUTRAL_MESSAGE, content: btoa(String.fromCharCode(...te.encode(vaultText))), branch });
    parent = r.commit.sha; baseTree = r.commit.tree.sha;
  }
  // 中身を暗号化して、4 MB ずつ木に足す（同じパスは上書き）
  const plan = planMigration(files.map(f => ({ path: f.path })));
  const byPath = new Map(files.map(f => [f.path, f]));
  let tree = baseTree, chunk = [], size = 0, done = 0;
  const flush = async () => {
    if (!chunk.length) return;
    for (const e of chunk) if (typeof e.content === "string" && nfc(e.path) !== VAULT_FILE && !TARGET_ALLOWED.has(nfc(e.path)) && !plainPath(e.path) && !isEnvelopeText(e.content)) throw new VaultError("plaintext", "暗号化していない中身を送ろうとしたので止めました");
    tree = (await call("POST", `/git/trees`, { base_tree: tree, tree: chunk })).sha;
    chunk = []; size = 0;
  };
  for (const path of plan.encrypt) {
    const content = await seal(session, path, await byPath.get(path).read());
    chunk.push({ path, mode: "100644", type: "blob", content }); size += content.length;
    onProgress(++done, plan.encrypt.length);
    if (size >= TREE_CHUNK_BYTES) await flush();
  }
  // 平文のまま移すもの（.gitignore・README.md・commands/・corrections.json）。vault.json は新しいものにする
  for (const path of plan.keep) if (nfc(path) !== VAULT_FILE) {
    const v = await byPath.get(path).read();
    if (typeof v === "string" && plainPath(path)) checkPlainContent(path, v);
    if (typeof v === "string") chunk.push({ path, mode: "100644", type: "blob", content: v });
  }
  chunk.push({ path: VAULT_FILE, mode: "100644", type: "blob", content: vaultText });
  await flush();
  const commit = await call("POST", `/git/commits`, { message: NEUTRAL_MESSAGE, tree, parents: [parent] });
  await call("PATCH", `/git/refs/heads/${branch}`, { sha: commit.sha, force: false });
  return { vault, recoveryCode, encrypted: plan.encrypt.length, kept: plan.keep.filter(p => nfc(p) !== VAULT_FILE), commit: commit.sha };
}

const api = {
  plainPath, COMMANDS_FORMAT, VAULT_FILE, FORMAT, VERSION, DEFAULT_ITERATIONS, MIN_ITERATIONS, MIN_PASSPHRASE, NEUTRAL_MESSAGE, VaultError,
  createVault, parseVaultFile, unlock, rewrap, seal, open, readText, readBytes, guardWrite,
  isEnvelopeText, isEnvelopeBytes, rememberSession, recallSession, rememberedInfo, forgetSession, newRecoveryCode, normRecovery, normPassphrase, planMigration, buildMigrationTree, copyEncrypted,
};
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenVault = api;
})(typeof window !== "undefined" ? window : globalThis);
