// tools/penarchive.html を本物のブラウザで開き、偽の GitHub（メモリの中）に対して
// 「暗号化がオフなら今までどおり」「オンにすると GitHub には暗号文だけが行く」を確かめる。合成データだけを使う。
//
// 実行: node scripts/penarchive-vault/browser-check.js
//   playwright（npm i -g playwright など）と Chrome / Chromium が要る。リポジトリの依存には入れない。
//   CHROME=/path/to/chrome で使うブラウザを選べる。
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
let playwright;
try { playwright = require("playwright"); } catch { try { playwright = require(require("node:child_process").execSync("npm root -g").toString().trim() + "/playwright"); } catch { console.log("playwright がないので飛ばします"); process.exit(0); } }
const CHROME = process.env.CHROME || (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);

const TOOLS = path.join(__dirname, "..", "..", "tools");
const MARK = 12.345;   // 合成の筆跡の座標（平文が漏れていないかをこの値で探す）
const PASS = "とても 長い 試験用の パスフレーズ";

// ---------- 偽の GitHub（git data API の必要な分だけ） ----------
function fakeGitHub(seed) {
  const blobs = new Map(), trees = new Map(), commits = new Map();
  const log = [];   // 書き込みの記録 { kind, body }
  const blobOf = buf => { const sha = crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex"); blobs.set(sha, buf); return sha; };
  const treeOf = map => { const sha = crypto.createHash("sha1").update(JSON.stringify([...map].sort())).digest("hex"); trees.set(sha, new Map(map)); return sha; };
  const commitOf = (tree, parents, message) => { const sha = crypto.createHash("sha1").update(tree + parents.join() + message + Math.random()).digest("hex"); commits.set(sha, { tree, parents, message }); return sha; };
  let head = commitOf(treeOf(new Map(Object.entries(seed).map(([p, t]) => [p, blobOf(Buffer.from(t))]))), [], "seed");
  function handle(method, url, body) {
    const u = new URL(url), p = u.pathname.replace(/^\/repos\/o\/r/, "");
    let m;
    if (method === "GET" && p === "/git/ref/heads/main") return { object: { sha: head } };
    if (method === "GET" && (m = p.match(/^\/git\/commits\/(\w+)$/))) { const c = commits.get(m[1]); return { sha: m[1], tree: { sha: c.tree }, message: c.message, committer: { date: new Date().toISOString() } }; }
    if (method === "GET" && (m = p.match(/^\/git\/trees\/(\w+)$/))) return { tree: [...trees.get(m[1])].map(([path, sha]) => ({ path, sha, type: "blob", mode: "100644" })), truncated: false };
    if (method === "GET" && (m = p.match(/^\/git\/blobs\/(\w+)$/))) return { sha: m[1], content: blobs.get(m[1]).toString("base64"), encoding: "base64" };
    if (method === "POST" && p === "/git/blobs") { log.push({ kind: "blob", body }); return { sha: blobOf(body.encoding === "base64" ? Buffer.from(body.content, "base64") : Buffer.from(body.content)) }; }
    if (method === "POST" && p === "/git/trees") {
      log.push({ kind: "tree", body });
      const map = new Map(body.base_tree ? trees.get(body.base_tree) : []);
      for (const e of body.tree) { if (e.sha === null) map.delete(e.path); else if (e.sha) map.set(e.path, e.sha); else map.set(e.path, blobOf(Buffer.from(e.content))); }
      return { sha: treeOf(map) };
    }
    if (method === "POST" && p === "/git/commits") { log.push({ kind: "commit", body }); return { sha: commitOf(body.tree, body.parents, body.message) }; }
    if (method === "PATCH" && p === "/git/refs/heads/main") { if (commits.get(body.sha).parents[0] !== head) return [422, { message: "not fast forward" }]; head = body.sha; return { ref: "refs/heads/main" }; }
    return [404, { message: "not found " + method + " " + p }];
  }
  const files = () => { const t = trees.get(commits.get(head).tree); return new Map([...t].map(([p, s]) => [p, blobs.get(s)])); };
  return { handle, log, files, head: () => commits.get(head) };
}

function serve() {
  return new Promise(res => {
    const s = http.createServer((req, rsp) => {
      const f = path.join(TOOLS, decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, ""));
      if (!f.startsWith(TOOLS) || !fs.existsSync(f)) { rsp.writeHead(404); return rsp.end(); }
      rsp.writeHead(200, { "content-type": f.endsWith(".html") ? "text/html; charset=utf-8" : f.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/octet-stream" });
      fs.createReadStream(f).pipe(rsp);
    }).listen(0, "127.0.0.1", () => res(s));
  });
}

// 合成の筆跡（ペンから受け取った形）。座標に MARK を入れる
const strokes = (t0, n) => Array.from({ length: n }, (_, i) => ({
  x: [MARK, MARK + 1 + i], y: [20 + i, 21 + i], time: [t0 + i * 1000, t0 + i * 1000 + 40], force: [0.5, 0.6],
  page: { section: 3, owner: 27, book: 1, page: 1 + i },
}));
const plainLeak = buf => buf.toString("utf8").includes(String(Math.round(MARK * 100)));

async function main() {
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const gh = fakeGitHub({ "README.md": "合成のライブラリ（試験用）\n" });
  const browser = await playwright.chromium.launch({ executablePath: CHROME });
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { if (!localStorage.getItem("pa.repo")) { localStorage.setItem("pa.repo", "o/r"); localStorage.setItem("pa.token", "test-token"); } });
  await ctx.route("https://api.github.com/**", async route => {
    const r = route.request();
    const out = gh.handle(r.method(), r.url(), r.postData() ? JSON.parse(r.postData()) : null);
    const [status, body] = Array.isArray(out) ? out : [r.method() === "POST" ? 201 : 200, out];
    await route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const open = async () => { await page.goto(origin + "/penarchive.html"); await page.waitForFunction(() => !document.querySelector("#app").hidden || !document.querySelector("#unlockBox").hidden || document.querySelector("#loginErr").textContent); };
  const importStrokes = async list => {
    const before = gh.log.length;
    await page.evaluate(list => { localStorage.setItem("pa.pen.pending", JSON.stringify({ at: Date.now(), strokes: list })); const b = document.createElement("button"); b.dataset.penAct = "retry"; document.body.append(b); b.click(); b.remove(); }, list);
    await page.waitForFunction(() => !localStorage.getItem("pa.pen.pending"), null, { timeout: 30000 });
    return gh.log.slice(before);
  };
  const step = (t) => console.log("・" + t);

  // ---- 1. 既定（vault.json なし・試験フラグなし）: 今までどおり平文で書く ----
  await open();
  assert.equal(await page.isVisible("#app"), true, "ライブラリが開かない: " + await page.textContent("#loginErr"));
  let w = await importStrokes(strokes(Date.UTC(2026, 11, 1, 1), 3));
  const t1 = w.find(x => x.kind === "tree").body.tree;
  const raw1 = t1.find(e => e.path.startsWith("raw/"));
  assert.ok(raw1 && JSON.parse(raw1.content).strokes.length === 3, "生データが平文の JSON で書かれていない");
  assert.match(w.find(x => x.kind === "commit").body.message, /^取り込み /);
  assert.ok(t1.every(e => e.content == null || !e.content.startsWith('{"penarchive-encrypted"')));
  await page.evaluate(() => { tab = "settings"; render(); });
  assert.equal(await page.isVisible("text=暗号化を始める"), false, "既定で暗号化の欄が出ている");
  // 論文の原本（バイト列）は今までどおり blob で書く
  w = gh.log.length;
  await page.evaluate(() => commitDocs(async () => ({ files: [["documents/t1/original.pdf", new Uint8Array([37, 80, 68, 70, 1, 2, 3])]], result: null }), "試験"));
  assert.equal(gh.log.slice(w)[0].kind, "blob");
  assert.deepEqual([...gh.files().get("documents/t1/original.pdf")], [37, 80, 68, 70, 1, 2, 3]);
  step("既定では今までどおり（平文・元のメッセージ・暗号化の欄なし）");

  // ---- 2. 試験フラグを立てて暗号化を始める ----
  await page.evaluate(() => { localStorage.setItem("pa.vaultExperimental", "1"); tab = "settings"; render(); });
  await page.fill("#vaultNew1", PASS); await page.fill("#vaultNew2", PASS); await page.check("#vaultAgree");
  await page.click("[data-vault-act=create]");
  await page.waitForSelector("[data-vault-act=hideCode]", { timeout: 60000 });
  const recovery = (await page.textContent("div[style*=monospace]")).trim();
  assert.match(recovery, /^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  const vf = JSON.parse(gh.files().get("vault.json").toString());
  assert.equal(vf.format, "penarchive-vault");
  assert.ok(!JSON.stringify(vf).includes(PASS) && !JSON.stringify(vf).includes(recovery.replace(/-/g, "")));
  step("vault.json を作り、回復コードを一度だけ出した");

  // ---- 3. 暗号化したあとの取り込み: GitHub には暗号文だけ ----
  w = await importStrokes(strokes(Date.UTC(2026, 11, 2, 1), 4));
  const t2 = w.find(x => x.kind === "tree").body.tree.filter(e => typeof e.content === "string");
  assert.ok(t2.length >= 2, "書いたファイルが少ない");
  for (const e of t2) { assert.ok(e.content.startsWith('{"penarchive-encrypted":1'), e.path + " が暗号化されていない"); assert.ok(!plainLeak(Buffer.from(e.content)), e.path + " に平文が漏れている"); }
  assert.equal(w.find(x => x.kind === "commit").body.message, "PenArchive: 更新（暗号化したライブラリ）");
  // 古い平文の生データはそのまま（移行はしない）
  const files = gh.files();
  assert.ok(JSON.parse(files.get(raw1.path).toString()).strokes, "古い生データが変わった");
  step(`暗号化したあとの取り込みは暗号文だけ（${t2.length} ファイル、メッセージも中立）`);

  // 設定の保存・論文の原本
  await page.evaluate(async () => { staged.settings = { digitMaxDistance: 0.31 }; await save(); });
  assert.ok(gh.files().get("settings.json").toString().startsWith('{"penarchive-encrypted"'));
  w = gh.log.length;
  await page.evaluate(() => commitDocs(async () => ({ files: [["documents/t2/original.pdf", new Uint8Array([37, 80, 68, 70, 9, 9])]], result: null }), "試験"));
  assert.ok(gh.log.slice(w).every(x => x.kind !== "blob"), "暗号化したライブラリで blob を直接作った");
  assert.ok(gh.files().get("documents/t2/original.pdf").toString().startsWith('{"penarchive-encrypted"'));
  assert.deepEqual(await page.evaluate(async () => [...await blobBytes(L.files.get("documents/t2/original.pdf").sha, "documents/t2/original.pdf")]), [37, 80, 68, 70, 9, 9]);
  assert.deepEqual(await page.evaluate(async () => [...await blobBytes(L.files.get("documents/t1/original.pdf").sha, "documents/t1/original.pdf")]), [37, 80, 68, 70, 1, 2, 3]);
  step("設定と論文の原本も暗号化して書き、読み戻せる（古い平文の原本も読める）");

  // IndexedDB のキャッシュにも平文を置かない（暗号化したあとのファイル）
  const cached = await page.evaluate(() => blobCache.get(L.files.get("settings.json").sha));
  assert.ok(String(cached).startsWith('{"penarchive-encrypted"'), "キャッシュに平文がある");

  // ---- 4. 読み直すと鍵を聞く。違うパスフレーズでは開かない。正しいもの・回復コードで開く ----
  const count = await page.evaluate(() => L.strokes.size);
  await open();
  assert.equal(await page.isVisible("#unlockBox"), true, "鍵を聞かれない");
  assert.equal(await page.isVisible("#app"), false);
  await page.fill("#vaultPass", PASS + "違う"); await page.click("#unlockGo");
  await page.waitForFunction(() => /違います/.test(document.querySelector("#unlockErr").textContent), null, { timeout: 30000 });
  await page.fill("#vaultPass", PASS); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 30000 });
  assert.equal(await page.evaluate(() => L.strokes.size), count);
  assert.equal(await page.evaluate(() => L.settings.digitMaxDistance), 0.31);
  await open();
  await page.fill("#vaultPass", recovery.toLowerCase()); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 30000 });
  assert.equal(await page.evaluate(() => L.strokes.size), count);
  step(`読み直すと鍵を聞き、パスフレーズでも回復コードでも同じ ${count} 画が読める`);

  // ---- 5. 鍵を閉じたまま書こうとしても書かない ----
  const n0 = gh.log.length;
  const err = await page.evaluate(async () => { vault.session = null; try { await api(repoPath("/git/trees"), { method: "POST", body: JSON.stringify({ tree: [{ path: "x.json", mode: "100644", type: "blob", content: "{}" }] }) }); return "書けてしまった"; } catch (e) { return e.code; } });
  assert.equal(err, "locked"); assert.equal(gh.log.length, n0);
  step("鍵が閉じていれば書き込まない");

  assert.deepEqual(errors, [], "ページのエラー: " + errors.join("\n"));
  await browser.close(); server.close();
  console.log("ok");
}
module.exports = { fakeGitHub, serve, playwright, CHROME };
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
