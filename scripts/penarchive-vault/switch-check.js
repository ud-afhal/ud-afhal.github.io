// 「リポジトリ・トークンを替える」が、確認の画面（confirm）が出ないブラウザでも動くことを確かめる。実行: node scripts/penarchive-vault/switch-check.js
"use strict";
const { fakeHub, serve, playwright, CHROME } = require("./browser-check.js");
const assert = require("node:assert/strict");
(async () => {
  const { handle } = fakeHub({ "o/r": { "README.md": "x\n" }, "o/s": { "settings.json": "{\"digitMaxDistance\":0.4}" } });
  const server = await serve(); const origin = `http://127.0.0.1:${server.address().port}`;
  const b = await playwright.chromium.launch({ executablePath: CHROME });
  const ctx = await b.newContext({ ...playwright.devices["iPad Pro 11"] });
  await ctx.addInitScript(() => { if (!sessionStorage.getItem("x")) { sessionStorage.setItem("x", 1); localStorage.setItem("pa.repo", "o/r"); localStorage.setItem("pa.token", "t"); } });
  await ctx.route("https://api.github.com/**", async route => { const r = route.request(); const out = handle(r.method(), r.url(), r.postData() ? JSON.parse(r.postData()) : null); const [status, body] = Array.isArray(out) ? out : [200, out]; await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }); });
  const page = await ctx.newPage(); page.on("dialog", d => { console.log("dialog (dismissed, like a webview without dialogs):", d.message()); d.dismiss(); }); page.on("pageerror", e => console.log("err", e.message));
  await page.goto(origin + "/penarchive.html"); await page.waitForSelector("#app:not([hidden])");
  // やめる
  await page.tap("#more"); await page.tap("#menu [data-logout]");
  assert.equal(await page.isVisible("#login"), true); assert.equal(await page.inputValue("#repoIn"), "o/r");
  await page.tap("#switchCancel"); assert.equal(await page.isVisible("#app"), true);
  assert.equal(await page.evaluate(() => localStorage.getItem("pa.token")), "t");
  // 替える
  await page.tap("#more"); await page.tap("#menu [data-logout]");
  await page.fill("#repoIn", "o/s"); await page.fill("#tokIn", "t2"); await page.tap("#go");
  await page.waitForSelector("#app:not([hidden])");
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem("pa.repo"), localStorage.getItem("pa.token"), L.settings.digitMaxDistance]), ["o/s", "t2", 0.4]);
  // トークンだけ消す
  await page.tap("#more"); await page.tap("#menu [data-logout]"); await page.tap("#tokClear");
  await page.waitForSelector("#login:not([hidden])");
  assert.equal(await page.evaluate(() => localStorage.getItem("pa.token")), null);
  console.log("ok"); await b.close(); server.close();
})().catch(e => { console.error(e); process.exit(1); });
