// 手元のライブラリの写し（git clone したもの）を偽の GitHub の o/r に読み込み、ページの画面から
// 「新しいリポジトリ（空の o/new）へ暗号化して移す → 読み直して鍵を開ける」を通し、編成の結果が変わらないことを確かめる。
// 本物の GitHub には何も書かない。手元の写しも書き換えない。
//
// 実行: node scripts/penarchive-vault/dry-run-library.js <ライブラリの写しのフォルダ>
//   フォルダを省くと、合成のライブラリ（ページでペンの取り込みをまねて作る）で同じことをする。
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const { fakeHub, serve, playwright, CHROME } = require("./browser-check.js");

const PASS = "試験用の 長い パスフレーズ です";
async function main() {
  const dir = process.argv[2];
  let seed = { "README.md": "合成のライブラリ\n" };
  if (dir) {
    const names = execFileSync("git", ["-C", dir, "ls-files", "-z"]).toString().split("\0").filter(Boolean);
    seed = Object.fromEntries(names.map(n => [n, fs.readFileSync(path.join(dir, n))]));
  }
  const bytesBefore = Object.values(seed).reduce((a, b) => a + Buffer.from(b).length, 0);
  const { hub, handle } = fakeHub({ "o/r": seed, "o/new": null, "o/full": { "raw/x.json": "{}" } });
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await playwright.chromium.launch({ executablePath: CHROME });
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { if (!localStorage.getItem("pa.repo")) { localStorage.setItem("pa.repo", "o/r"); localStorage.setItem("pa.token", "t"); } });
  await ctx.route("https://api.github.com/**", async route => {
    const r = route.request();
    const out = handle(r.method(), r.url(), r.postData() ? JSON.parse(r.postData()) : null);
    const [status, body] = Array.isArray(out) ? out : [r.method() === "POST" ? 201 : 200, out];
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => d.accept());
  if (process.env.DEBUG) { page.on("console", m => console.log("console:", m.text())); page.on("dialog", d => console.log("dialog:", d.message())); }
  const open = async (q = "") => { await page.goto(origin + "/penarchive.html" + q); await page.waitForFunction(() => !document.querySelector("#app").hidden || !document.querySelector("#unlockBox").hidden || document.querySelector("#loginErr").textContent, null, { timeout: 120000 }); };
  const snapshot = () => page.evaluate(() => ({
    strokes: L.strokes.size, raws: L.rawList.length, notes: L.notes.length, legacy: L.legacy.length, pending: allPending().length, docs: (L.docs?.documents || []).length,
    canon: E.canonJSON(L.res.notes.map(n => n.manifest)), items: E.canonJSON(L.corr.items), pins: E.canonJSON(L.pins),
  }));

  await open("?vault=1");
  assert.equal(await page.isVisible("#app"), true, await page.textContent("#loginErr"));
  if (!dir) {   // 合成の筆跡を取り込んでおく
    await page.evaluate(() => { const t0 = Date.UTC(2026, 11, 1, 1); localStorage.setItem("pa.pen.pending", JSON.stringify({ at: Date.now(), strokes: Array.from({ length: 5 }, (_, i) => ({ x: [12.345, 13 + i], y: [20, 21], time: [t0 + i * 1000, t0 + i * 1000 + 40], force: [0.5, 0.6], page: { section: 3, owner: 27, book: 1, page: 1 } })) })); const b = document.createElement("button"); b.dataset.penAct = "retry"; document.body.append(b); b.click(); b.remove(); });
    await page.waitForFunction(() => !localStorage.getItem("pa.pen.pending") && L.strokes.size === 5, null, { timeout: 30000 });
    await page.waitForTimeout(500);
  }
  const before = await snapshot();
  console.log(`平文のまま開いた: 生データ ${before.raws}・${before.strokes} 画・ノート ${before.notes}・古い形 ${before.legacy}・要確認 ${before.pending}`);
  const oldHead = hub["o/r"].head();

  const fillAndGo = async (target, p1 = PASS, p2 = PASS) => {
    await page.evaluate(() => { tab = "settings"; render(); });
    await page.fill("#migTarget", target); await page.fill("#migPass1", p1); await page.fill("#migPass2", p2); await page.check("#migAgree");
    await page.click("[data-vault-act=migrate]");
    await page.waitForFunction(() => /移しました|移せませんでした/.test(vaultMig), null, { timeout: 60000 });
    return page.evaluate(() => vaultMig);
  };
  // 中身のあるリポジトリ・存在しないリポジトリには移さない
  assert.match(await fillAndGo("o/full"), /空ではありません/);
  assert.match(await fillAndGo("o/none"), /見つかりません/);
  assert.match(await fillAndGo("o/new", "short", "short"), /12 文字以上/);
  assert.equal(hub["o/new"].files().size, 0);

  let t = Date.now();
  const msg = await fillAndGo("o/new");
  assert.match(msg, /^移しました/, msg);
  console.log(`${msg}（${Date.now() - t} ms）`);
  const recovery = (await page.textContent("div[style*=monospace]")).trim();
  assert.equal(await page.evaluate(() => localStorage.getItem("pa.repo")), "o/new");
  assert.equal(hub["o/r"].head(), oldHead, "元のリポジトリが変わった");

  const after = hub["o/new"].files();
  const plain = [...after].filter(([p, b]) => !["README.md", ".gitignore", "vault.json"].includes(p) && !b.toString("latin1").startsWith('{"penarchive-encrypted"')).map(([p]) => p);
  assert.deepEqual(plain, [], "暗号化されていないファイル");
  assert.ok(!after.get("vault.json").toString().includes(recovery.replace(/-/g, "")));
  const bytesAfter = [...after.values()].reduce((a, b) => a + b.length, 0);
  console.log(`移した先: ${after.size} ファイル、${(bytesBefore / 1048576).toFixed(2)} MB → ${(bytesAfter / 1048576).toFixed(2)} MB`);
  // 元の平文のキャッシュを消した
  assert.equal(await page.evaluate(async () => { const db = await new Promise(r => { const q = indexedDB.open("penarchive", 1); q.onsuccess = () => r(q.result); }); return new Promise(r => { const q = db.transaction("blobs").objectStore("blobs").getAllKeys(); q.onsuccess = () => r(q.result.length); }); }), 0);

  // 読み直すと鍵を聞く。パスフレーズで開いて、元と同じ
  await open();
  assert.equal(await page.isVisible("#unlockBox"), true);
  assert.equal(await page.isVisible("#tokIn"), false, "鍵を聞く画面でトークンの欄が出ている");
  await page.click("#unlockSwitch"); assert.equal(await page.isVisible("#tokIn"), true);
  assert.equal(await page.evaluate(() => localStorage.getItem("pa.token")), "t", "トークンが保存されていない");
  await open();
  t = Date.now();
  await page.uncheck("#vaultRemember");   // ここでは毎回パスフレーズを聞かせて確かめる（保存は browser-check.js で確かめる）
  await page.fill("#vaultPass", PASS); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 120000 });
  console.log(`鍵を開けて読み直した（${Date.now() - t} ms）`);
  const re = await snapshot();
  for (const k of Object.keys(before)) assert.ok(re[k] === before[k], k + " が変わった");
  // 回復コードでも開ける
  await open(); await page.uncheck("#vaultRemember"); await page.fill("#vaultPass", recovery); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 120000 });
  // 移したあとの保存も暗号化される
  await page.evaluate(async () => { staged.settings = { digitMaxDistance: 0.29 }; await save(); });
  assert.ok(hub["o/new"].files().get("settings.json").toString().startsWith('{"penarchive-encrypted"'));
  const saved = await snapshot();
  console.log("移行の前後で、筆跡・ノートの編成・訂正・固定・要確認・論文の数が同じ。回復コードでも開け、移したあとの保存も暗号化される");
  // パスフレーズを変え、回復コードを作り直す
  const NEW = "新しい 試験用の パスフレーズ です";
  await page.evaluate(() => { tab = "settings"; render(); document.querySelectorAll("details").forEach(d => d.open = true); });
  await page.fill("#rekeyOld", PASS); await page.fill("#rekeyNew1", NEW); await page.fill("#rekeyNew2", NEW); await page.check("#rekeyRecovery");
  await page.click("[data-vault-act=rekey]");
  await page.waitForSelector("[data-vault-act=hideCode]", { timeout: 60000 });
  const recovery2 = (await page.textContent("div[style*=monospace]")).trim();
  assert.notEqual(recovery2, recovery);
  const tryUnlock = async secret => { await open(); await page.uncheck("#vaultRemember"); await page.fill("#vaultPass", secret); await page.click("#unlockGo");
    await page.waitForFunction(() => !document.querySelector("#app").hidden || /違います/.test(document.querySelector("#unlockErr").textContent), null, { timeout: 60000 });
    return page.isVisible("#app"); };
  assert.equal(await tryUnlock(PASS), false); assert.equal(await tryUnlock(recovery), false);
  assert.equal(await tryUnlock(recovery2), true); assert.equal(await tryUnlock(NEW), true);
  assert.ok((await snapshot()).canon === saved.canon, "鍵を包み直したあと、編成の結果が変わった");
  console.log("パスフレーズの変更と回復コードの作り直し: 古いものでは開けず、新しいもので開ける");
  assert.deepEqual(errors, []);
  await browser.close(); server.close();
  console.log("ok");
}
main().catch(e => { console.error(e); process.exit(1); });
