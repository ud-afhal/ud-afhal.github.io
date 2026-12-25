// 「宣言の確認」（自信のない宣言の印 unsure）を本物のブラウザで確かめる。偽の GitHub（メモリの中）と合成の筆跡だけを使う。
// - 確認待ちの取り込みに unsure の印があると、要確認の最初に「宣言の確認」として出る（タブの数にも入る）
// - 確かめる宣言の前後のページの筆跡が、そこで見られる（ノートの表示には出ない）
// - 読みを選ぶと、その取り込みの {"confirmed": …} が足され、その取り込みのページがノートに出る
// - 保存すると、corrections.json に読みの訂正と確定の印が入り、commands/ には unsure の印が入らない
// - 別の紙が混ざった疑いの要確認で、今のページと、分けた場合の 2 枚が見られる
//
// 実行: node scripts/penarchive-unsure-check.js
//   playwright と Chrome / Chromium が要る（browser-check.js と同じ）。
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { fakeGitHub } = require("./penarchive-vault/fake-github.js");
const E = require("../tools/penarchive-engine.js");
let playwright;
try { playwright = require("playwright"); } catch { try { playwright = require(require("node:child_process").execSync("npm root -g").toString().trim() + "/playwright"); } catch { console.log("playwright がないので飛ばします"); process.exit(0); } }
const CHROME = process.env.CHROME || (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
const TOOLS = path.join(__dirname, "..", "tools");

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

// 合成の生データ（raw/<名前>.json の形）。座標はセルの 1/100
function library() {
  let seq = 0, t = Date.UTC(2026, 11, 10, 1, 0, 0);
  const mk = (list, pts, gap = 1500) => { seq++; t += gap; list.push({ id: E.StrokeKey.time(t) + "-" + String(seq).padStart(4, "0"), t0: t,
    x: pts.map(p => Math.round(p[0] * 100)), y: pts.map(p => Math.round(p[1] * 100)), dt: pts.map((_, i) => (i ? 20 : 0)), f: pts.map(() => 500), page: { section: 3, owner: 27, book: 1, page: 1 } }); };
  const line = (a, b) => Array.from({ length: 11 }, (_, k) => [a[0] + (b[0] - a[0]) * k / 10, a[1] + (b[1] - a[1]) * k / 10]);
  const body = (list, y, n) => { for (let i = 0; i < n; i++) mk(list, line([20 + i * 8, y], [26 + i * 8, y + 3])); };
  const a = [], b = [];
  body(a, 15, 3);
  t += 3 * 3600e3;
  mk(b, line([113, 3], [113, 7]));            // 宣言の欄に縦棒 1 本（数字の 1 と読める）
  const key = b[0].id;
  t += 5000; body(b, 30, 4);
  const turn = b.length; t += 10000; body(b, 60, 2);   // 宣言のないまま紙のコードが変わる
  for (const s of b.slice(turn)) s.page = { ...s.page, page: 2 };
  const raw = (id, strokes) => JSON.stringify({ version: 2, id, importedAt: new Date(strokes[0].t0).toISOString(), source: "offline", timeZone: "Asia/Tokyo", strokes });
  const corr = { items: [{ confirmedThrough: "20261210-001" }, { unsure: key, reason: "縦棒 1 本。1 か、宣言ではないか", candidates: ["7"] }] };
  return { key, turn: b[turn].id, files: { "raw/20261210-001.json": raw("20261210-001", a), "raw/20261211-001.json": raw("20261211-001", b), "corrections.json": JSON.stringify(corr) } };
}

async function main() {
  const lib = library();
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const gh = fakeGitHub(lib.files);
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
  const step = t => console.log("・" + t);
  try {
    await page.goto(origin + "/penarchive.html");
    await page.waitForFunction(() => !document.querySelector("#app").hidden || document.querySelector("#loginErr").textContent);
    assert.equal(await page.isVisible("#app"), true, "ライブラリが開かない: " + await page.textContent("#loginErr"));
    const pagesShown = () => page.evaluate(() => L.notes.reduce((k, n) => k + n.pages.length, 0));
    const before = await pagesShown();
    assert.deepEqual(await page.evaluate(() => unconfirmedRaws()), ["20261211-001"]);
    assert.deepEqual(await page.evaluate(() => L.res.invalid), [], "unsure が不正な訂正になった");

    await page.evaluate(() => { tab = "pending"; render(); });
    const badge = await page.textContent('[data-tab="pending"] .badge');
    assert.equal(badge.trim(), "1", "要確認の数に自信のない宣言が入っていない");
    const text = await page.textContent("#view");
    assert.match(text, /宣言の確認/); assert.match(text, /20261211-001/); assert.match(text, /縦棒 1 本/);
    // ページでは宣言を読まないので、訂正のない宣言は「まだ読んでいない」と出し、「この読みでよい」は出さない
    assert.match(text, /まだ読んでいない/);
    assert.ok(!(await page.isVisible(`button[data-read="${lib.key}"][data-v="check"]:has-text("この読みでよい")`)), "読んでいない宣言に「この読みでよい」が出た");
    assert.ok(await page.isVisible(`button[data-read="${lib.key}"][data-v="7"]`), "候補の読みが出ていない");
    step("確認待ちの取り込みの自信のない宣言が、要確認の最初に出る（数 1）");
    // 宣言の前のページ（確定した取り込みの 3 画）と、あとのページ（確認待ちの 6 画 + 橙の宣言 1 画）
    const cards = page.locator(".declPages .card");
    assert.equal(await cards.count(), 2);
    assert.match(await cards.nth(0).textContent(), /宣言の前に書いていたページ/);
    assert.match(await cards.nth(1).textContent(), /宣言のあとに書いたページ/);
    assert.equal(await cards.nth(0).locator("polyline").count(), 3);
    assert.equal(await cards.nth(1).locator("polyline").count(), 7);
    assert.equal(await cards.nth(1).locator('polyline[stroke="#d9480f"]').count(), 1, "確かめる宣言が橙になっていない");
    assert.equal(await pagesShown(), before, "確認待ちのページがノートの表示に出た");
    const w0 = (await cards.nth(1).boundingBox()).width;
    await cards.nth(1).click();
    assert.ok((await cards.nth(1).boundingBox()).width > w0 * 1.5, "押しても拡大しない");
    await cards.nth(1).click();
    await page.click(`button[data-ref="${lib.key}"]`); assert.equal(await cards.count(), 0);
    await page.click(`button[data-ref="${lib.key}"]`); assert.equal(await cards.count(), 2);
    assert.deepEqual(await page.evaluate(() => staged.add), [], "ページを見ただけで訂正が付いた");
    step("確かめる宣言の前後のページが見られ、押すと拡大する（ノートの表示には出ない）");
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });

    await page.click(`button[data-read="${lib.key}"][data-v="7"]`);
    const staged = await page.evaluate(() => staged.add);
    assert.deepEqual(staged, [{ command: lib.key, read: "7" }, { confirmed: "20261211-001" }]);
    assert.deepEqual(await page.evaluate(() => unconfirmedRaws()), []);
    assert.ok(await pagesShown() > before, "確定した取り込みのページが出ていない");
    assert.doesNotMatch(await page.textContent("#view"), /宣言の確認/);
    step("読みを選ぶと確定の印が足され（未保存）、その取り込みのページが出る");

    await page.evaluate(async () => { await save(); });
    const files = gh.files();
    const items = JSON.parse(files.get("corrections.json").toString()).items;
    assert.ok(items.some(c => c.unsure === lib.key), "unsure の印が消えた");
    assert.ok(items.some(c => c.command === lib.key && c.read === "7"));
    assert.ok(items.some(c => c.confirmed === "20261211-001"));
    const cmd = files.get("commands/20261211-001.json");
    if (cmd) assert.ok(!cmd.toString().includes('"unsure"'), "commands/ に unsure が入った");
    step("保存すると、読みの訂正と確定の印が corrections.json に入る（commands/ に unsure は入らない）");
    // 混ざった疑い（紙のコードが変わった）: 今のページと、分けた場合の 2 枚が見られ、実際に分けた結果と画の数が合う
    const sheet = page.locator('tr:has(> td > button[data-peek="sheet"])').first();
    assert.equal(await sheet.locator(".card").count(), 3, "混ざった疑いのページが開いていない");
    if (process.env.SHOT2) await sheet.screenshot({ path: process.env.SHOT2 });
    const moved = await sheet.locator(".card").nth(0).locator('polyline[stroke="#d9480f"]').count();
    assert.equal(moved, 2);
    assert.equal(await sheet.locator(".card").nth(1).locator('polyline:not([stroke="#666"])').count(), 4);
    assert.equal(await sheet.locator(".card").nth(2).locator("polyline").count(), moved);
    await sheet.locator("button[data-peek]").click(); assert.equal(await sheet.locator(".card").count(), 0);
    await sheet.locator("button[data-peek]").click(); assert.equal(await sheet.locator(".card").count(), 3);
    const n0 = await pagesShown();
    await page.click("button[data-pend-split]");
    assert.equal(await pagesShown(), n0 + 1);
    assert.ok(await page.evaluate(k => L.notes.some(n => n.pages.some(p => p.strokes[0] === k && p.strokes.length === 2)), lib.turn), "分けた結果が見せたものと違う");
    step("混ざった疑いのページで、今の 1 枚と分けた場合の 2 枚が見られ、分けた結果と合う");
    assert.deepEqual(errors, []);
    console.log("ok");
  } finally {
    await browser.close(); server.close();
  }
}
main().catch(e => { console.error(e); process.exit(1); });
