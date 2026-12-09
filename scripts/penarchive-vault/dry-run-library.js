// 手元のライブラリの写し（git clone したもの）を偽の GitHub に読み込み、ブラウザの中だけで
// 「暗号化を始める → 一括移行 → 読み直して鍵を開ける」を通して、編成の結果が変わらないことを確かめる。
// 本物の GitHub には何も書かない。手元の写しも書き換えない。
//
// 実行: node scripts/penarchive-vault/dry-run-library.js <ライブラリの写しのフォルダ>
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const { fakeGitHub, serve, playwright, CHROME } = require("./browser-check.js");

const PASS = "試験用の 長い パスフレーズ です";
async function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error("ライブラリの写しのフォルダを指定してください");
  const names = execFileSync("git", ["-C", dir, "ls-files", "-z"]).toString().split("\0").filter(Boolean);
  const seed = Object.fromEntries(names.map(n => [n, fs.readFileSync(path.join(dir, n))]));
  const bytesBefore = names.reduce((a, n) => a + seed[n].length, 0);
  const gh = fakeGitHub(seed);
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await playwright.chromium.launch({ executablePath: CHROME });
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { localStorage.setItem("pa.repo", "o/r"); localStorage.setItem("pa.token", "t"); localStorage.setItem("pa.vaultExperimental", "1"); });
  await ctx.route("https://api.github.com/**", async route => {
    const r = route.request();
    const out = gh.handle(r.method(), r.url(), r.postData() ? JSON.parse(r.postData()) : null);
    const [status, body] = Array.isArray(out) ? out : [r.method() === "POST" ? 201 : 200, out];
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", e => errors.push(e.message));
  const open = async () => { await page.goto(origin + "/penarchive.html"); await page.waitForFunction(() => !document.querySelector("#app").hidden || !document.querySelector("#unlockBox").hidden || document.querySelector("#loginErr").textContent, null, { timeout: 120000 }); };
  const snapshot = () => page.evaluate(() => ({
    strokes: L.strokes.size, raws: L.rawList.length, notes: L.notes.length, legacy: L.legacy.length,
    pending: allPending().length, docs: (L.docs?.documents || []).length,
    canon: E.canonJSON(L.res.notes.map(n => n.manifest)), items: E.canonJSON(L.corr.items), pins: E.canonJSON(L.pins),
  }));

  let t = Date.now();
  await open();
  assert.equal(await page.isVisible("#app"), true, await page.textContent("#loginErr"));
  const before = await snapshot();
  console.log(`平文のまま開いた: 生データ ${before.raws}・${before.strokes} 画・ノート ${before.notes}・古い形 ${before.legacy}・要確認 ${before.pending}（${Date.now() - t} ms）`);

  // 暗号化を始める（画面から）
  await page.evaluate(() => { tab = "settings"; render(); });
  await page.fill("#vaultNew1", PASS); await page.fill("#vaultNew2", PASS); await page.check("#vaultAgree");
  await page.click("[data-vault-act=create]");
  await page.waitForSelector("[data-vault-act=hideCode]", { timeout: 60000 });
  // 一括移行（ページにはまだボタンがないので、ページの関数を直接呼ぶ）
  t = Date.now();
  const plan = await page.evaluate(async () => {
    await loadAll(true);
    const files = [];
    for (const [p, f] of L.files) files.push({ path: f.path, isEnvelope: V.isEnvelopeText(await blobRawText(f.sha)) });
    const plan = V.planMigration(files);
    const read = async p => { const f = L.files.get(nfc(p)); return /\.pdf$/i.test(p) ? blobBytes(f.sha, p) : blobText(f.sha, p); };
    const tree = await V.buildMigrationTree(vault, plan, read);
    const tr = await api(repoPath(`/git/trees`), { method: "POST", body: JSON.stringify({ base_tree: L.head.tree, tree }) });
    const c = await api(repoPath(`/git/commits`), { method: "POST", body: JSON.stringify({ message: "移行", tree: tr.sha, parents: [L.head.sha] }) });
    await api(repoPath(`/git/refs/heads/main`), { method: "PATCH", body: JSON.stringify({ sha: c.sha, force: false }) });
    return { encrypt: plan.encrypt.length, keep: plan.keep, done: plan.done.length };
  });
  console.log(`移行: 暗号化 ${plan.encrypt} ファイル・平文のまま ${plan.keep.join(", ")}（${Date.now() - t} ms）`);

  const after = gh.files();
  let plain = [];
  for (const [p, b] of after) if (!plan.keep.includes(p) && !b.toString("latin1").startsWith('{"penarchive-encrypted"')) plain.push(p);
  assert.deepEqual(plain, [], "暗号化されていないファイル");
  const bytesAfter = [...after.values()].reduce((a, b) => a + b.length, 0);
  console.log(`大きさ: ${(bytesBefore / 1048576).toFixed(2)} MB → ${(bytesAfter / 1048576).toFixed(2)} MB`);
  assert.equal(gh.head().message, "PenArchive: 更新（暗号化したライブラリ）");

  // 読み直して鍵を開ける
  await page.evaluate(() => indexedDB.deleteDatabase("penarchive"));
  await open();
  assert.equal(await page.isVisible("#unlockBox"), true);
  t = Date.now();
  await page.fill("#vaultPass", PASS); await page.click("#unlockGo");
  await page.waitForSelector("#app:not([hidden])", { timeout: 120000 });
  console.log(`鍵を開けて読み直した（${Date.now() - t} ms、キャッシュなし）`);
  const re = await snapshot();
  for (const k of Object.keys(before)) assert.equal(re[k], before[k], k + " が変わった");
  console.log("移行の前後で、筆跡・ノートの編成・訂正・固定・要確認・論文の数が同じ");
  assert.deepEqual(errors, []);
  await browser.close(); server.close();
  console.log("ok");
}
main().catch(e => { console.error(e); process.exit(1); });
