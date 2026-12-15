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
const { fakeGitHub, fakeHub } = require("./fake-github.js");
const assert = require("node:assert/strict");
let playwright;
try { playwright = require("playwright"); } catch { try { playwright = require(require("node:child_process").execSync("npm root -g").toString().trim() + "/playwright"); } catch { console.log("playwright がないので飛ばします"); process.exit(0); } }
const CHROME = process.env.CHROME || (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);

const TOOLS = path.join(__dirname, "..", "..", "tools");
const MARK = 12.345;   // 合成の筆跡の座標（平文が漏れていないかをこの値で探す）
const PASS = "とても 長い 試験用の パスフレーズ";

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
  await page.evaluate(() => { localStorage.setItem("pa.vaultExperimental", "1"); tab = "settings"; render(); document.querySelector("#vaultInPlace").open = true; });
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
  assert.equal(await page.isChecked("#vaultRemember"), true, "「この端末に鍵を保存する」が既定で入っていない");
  await page.uncheck("#vaultRemember");
  await page.fill("#vaultPass", PASS); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 30000 });
  assert.equal(await page.evaluate(() => L.strokes.size), count);
  assert.equal(await page.evaluate(() => L.settings.digitMaxDistance), 0.31);
  await open();
  assert.equal(await page.isVisible("#unlockBox"), true, "保存しないを選んだのに鍵を聞かれない");
  await page.fill("#vaultPass", recovery.toLowerCase()); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 30000 });
  assert.equal(await page.evaluate(() => L.strokes.size), count);
  step(`読み直すと鍵を聞き、パスフレーズでも回復コードでも同じ ${count} 画が読める`);

  // ---- 4b. 鍵をこの端末に保存した: 読み直してもパスフレーズを聞かない。鍵は取り出せず、GitHub にも行かない ----
  const logBefore = gh.log.length;
  await open();
  assert.equal(await page.isVisible("#app"), true, "保存した鍵で開かない");
  assert.equal(await page.isVisible("#unlockBox"), false);
  assert.equal(await page.evaluate(() => L.strokes.size), count);
  assert.equal(await page.evaluate(() => vault.session.remembered), true);
  const rec = await page.evaluate(() => new Promise((res, rej) => { const q = indexedDB.open("penarchive-vault-keys"); q.onerror = rej; q.onsuccess = () => {
    const g = q.result.transaction("keys").objectStore("keys").get("o/r"); g.onsuccess = async () => { const r = g.result; let exported = "取り出せた";
      try { await crypto.subtle.exportKey("raw", r.dataKey); } catch (e) { exported = e.name; }
      res({ fields: Object.keys(r).sort(), keyId: r.keyId, extractable: [r.dataKey.extractable, r.nameKey.extractable], exported }); }; }; }));
  assert.deepEqual(rec.fields, ["dataKey", "keyId", "nameKey", "saved"]);
  assert.equal(rec.keyId, vf.keyId);
  assert.deepEqual(rec.extractable, [false, false]);
  assert.equal(rec.exported, "InvalidAccessError");
  // 読み直しのあいだに GitHub へ送ったのは読み出し（GET）だけ
  assert.ok(gh.log.slice(logBefore).every(x => !x.body), "鍵で開くときに GitHub へ何か送った");
  // 開いたあとに書いたものも暗号文だけ（保存した鍵で暗号化できる）
  w = await importStrokes(strokes(Date.UTC(2026, 11, 3, 1), 2));
  for (const e of w.find(x => x.kind === "tree").body.tree.filter(e => typeof e.content === "string")) assert.ok(e.content.startsWith('{"penarchive-encrypted":1'), e.path);
  // GitHub に送ったすべての本文に、鍵の手がかり（IndexedDB の名前・保存日など）が入っていない
  assert.ok(gh.log.every(x => !JSON.stringify(x.body ?? "").includes("penarchive-vault-keys")));
  const count2 = count + 2;
  await open();
  assert.equal(await page.isVisible("#app"), true);
  assert.equal(await page.evaluate(() => L.strokes.size), count2);
  step("この端末に鍵を保存すると、読み直してもパスフレーズを聞かない（鍵は取り出せない CryptoKey、GitHub へは暗号文だけ）");

  // ---- 4c. 訂正（corrections.json）は平文で置く。前に暗号文で置いたものは、ボタンで平文に移る ----
  await page.evaluate(async () => {
    const env = await PenVault.seal(vault.session, "corrections.json", E.appleJSON({ version: 1, items: [{ note: "n-x", title: "題名" }] }));
    const tree = await api(repoPath("/git/trees"), { method: "POST", body: JSON.stringify({ base_tree: L.head.tree, tree: [{ path: "corrections.json", mode: "100644", type: "blob", content: env }] }) });
    const c = await api(repoPath("/git/commits"), { method: "POST", body: JSON.stringify({ message: "m", tree: tree.sha, parents: [L.head.sha] }) });
    await api(repoPath("/git/refs/heads/main"), { method: "PATCH", body: JSON.stringify({ sha: c.sha, force: false }) });
  });
  assert.ok(gh.files().get("corrections.json").toString().startsWith('{"penarchive-encrypted":1'));
  await open();
  assert.deepEqual(await page.evaluate(() => L.corr.items), [{ note: "n-x", title: "題名" }]);
  await page.evaluate(() => { tab = "settings"; render(); });
  w = gh.log.length;
  await page.click("[data-cmd-export]");
  for (let i = 0; i < 50 && !gh.log.slice(w).some(x => x.kind === "commit"); i++) await page.waitForTimeout(200);
  const t4 = gh.log.slice(w).find(x => x.kind === "tree").body.tree;
  assert.deepEqual(JSON.parse(t4.find(e => e.path === "corrections.json").content).items, [{ note: "n-x", title: "題名" }]);
  assert.ok(!gh.files().get("corrections.json").toString().startsWith('{"penarchive-encrypted"'), "corrections.json が平文に移っていない");
  // 平文に移ったあとの保存でも平文のまま。ほかのファイルは暗号文
  await page.evaluate(() => stage({ note: "n-y", title: "二つ目" }));
  w = gh.log.length;
  await page.evaluate(() => save());
  for (let i = 0; i < 50 && !gh.log.slice(w).some(x => x.kind === "commit"); i++) await page.waitForTimeout(200);
  for (const e of gh.log.slice(w).find(x => x.kind === "tree").body.tree.filter(e => typeof e.content === "string"))
    assert.equal(e.content.startsWith('{"penarchive-encrypted":1'), !(e.path === "corrections.json" || e.path.startsWith("commands/")), e.path);
  assert.equal(JSON.parse(gh.files().get("corrections.json").toString()).items.length, 2);
  step("訂正（corrections.json）は平文で置き、前に暗号文で置いたものはボタンで平文に移る（ほかのファイルは暗号文のまま）");

  // vault.json の鍵と違う鍵が置いてあれば使わずに消し、パスフレーズを聞く
  await page.evaluate(() => new Promise(res => { const q = indexedDB.open("penarchive-vault-keys"); q.onsuccess = () => { const st = q.result.transaction("keys", "readwrite").objectStore("keys"); const g = st.get("o/r"); g.onsuccess = () => { st.put({ ...g.result, keyId: "0000000000000000" }, "o/r").onsuccess = res; }; }; }));
  await open();
  assert.equal(await page.isVisible("#unlockBox"), true, "違う鍵で開こうとした");
  assert.equal(await page.evaluate(() => PenVault.rememberedInfo("o/r")), null, "違う鍵を消していない");
  await page.fill("#vaultPass", PASS); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 30000 });
  // 保存したデータが消えた（Safari が消したときなど）ときもパスフレーズに戻る
  await page.evaluate(() => new Promise(res => { const q = indexedDB.deleteDatabase("penarchive-vault-keys"); q.onsuccess = q.onerror = q.onblocked = res; }));
  await open();
  assert.equal(await page.isVisible("#unlockBox"), true, "鍵が消えたのにパスフレーズを聞かない");
  await page.fill("#vaultPass", PASS); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 30000 });
  step("置いた鍵が vault.json と違う・消えたときは、パスフレーズを聞く");

  // パスフレーズを変えても、保存した鍵はそのまま使える（主鍵は同じ）
  await page.evaluate(() => { tab = "settings"; render(); });
  const PASS2 = PASS + " その二";
  await page.evaluate(() => document.querySelector("#rekeyForm").closest("details").open = true);
  await page.fill("#rekeyOld", PASS); await page.fill("#rekeyNew1", PASS2); await page.fill("#rekeyNew2", PASS2);
  await page.click("[data-vault-act=rekey]");
  await page.waitForFunction(() => /パスフレーズを変えました/.test(document.querySelector("#msg").textContent), null, { timeout: 60000 });
  await open();
  assert.equal(await page.isVisible("#app"), true, "パスフレーズを変えたら保存した鍵で開かなくなった");
  // 「この端末の鍵を消す」
  await page.evaluate(() => { tab = "settings"; render(); });
  await Promise.all([page.waitForEvent("load"), page.click("[data-vault-act=forget]")]);
  await page.waitForFunction(() => !document.querySelector("#unlockBox").hidden || !document.querySelector("#app").hidden);
  assert.equal(await page.isVisible("#unlockBox"), true, "鍵を消したのにパスフレーズを聞かない");
  assert.equal(await page.evaluate(() => PenVault.rememberedInfo("o/r")), null);
  await page.fill("#vaultPass", PASS); await page.click("#unlockGo");
  await page.waitForFunction(() => /違います/.test(document.querySelector("#unlockErr").textContent), null, { timeout: 30000 });
  await page.uncheck("#vaultRemember");
  await page.fill("#vaultPass", PASS2); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 30000 });
  assert.equal(await page.evaluate(() => PenVault.rememberedInfo("o/r")), null);
  step("パスフレーズを変えても保存した鍵は使え、「この端末の鍵を消す」で次からパスフレーズを聞く");

  // ---- 5. 鍵を閉じたまま書こうとしても書かない ----
  const n0 = gh.log.length;
  const err = await page.evaluate(async () => { vault.session = null; try { await api(repoPath("/git/trees"), { method: "POST", body: JSON.stringify({ tree: [{ path: "x.json", mode: "100644", type: "blob", content: "{}" }] }) }); return "書けてしまった"; } catch (e) { return e.code; } });
  assert.equal(err, "locked"); assert.equal(gh.log.length, n0);
  step("鍵が閉じていれば書き込まない");

  assert.deepEqual(errors, [], "ページのエラー: " + errors.join("\n"));
  await browser.close(); server.close();
  console.log("ok");
}
module.exports = { fakeGitHub, fakeHub, serve, playwright, CHROME };
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
