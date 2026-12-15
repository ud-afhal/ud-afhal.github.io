// 宣言を表にまとめて Gemini に読ませる（penarchive-llm.js）の試験。API は呼ばない（fetch を差し替える）。
// 実行: node --test scripts/penarchive-llm.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const LLM = require("../tools/penarchive-llm.js");

const answer = o => ({ candidates: [{ content: { parts: [{ text: typeof o === "string" ? o : JSON.stringify(o) }] } }] });

test("番号つきの答えを、番号の順の配列にする（順不同・抜け・重複・形の違う答え）", () => {
  const r = LLM.parseResponse(answer({ items: [
    { no: 3, read: "Δ6", confidence: 0.9, note: "閉じた三角形" },
    { no: 1, read: "Σ 01", confidence: 2 },
    { no: 4, read: "A6", confidence: 0.5 },
    { no: 5, read: "2", confidence: 0.5 }, { no: 5, read: "3", confidence: 0.5 },
    { no: 9, read: "1", confidence: 0.5 },
  ] }), 5);
  assert.deepEqual(r[0], { read: "Σ01", confidence: 1, note: "" });
  assert.match(r[1].error, /番号がありません/);
  assert.equal(r[2].read, "Δ6");
  assert.match(r[3].error, /宣言の形ではない/);
  assert.match(r[4].error, /2 つ/);
});

test("答え全体が読めないときは例外にする", () => {
  assert.throws(() => LLM.parseResponse(answer("Δ6"), 1), /JSON/);
  assert.throws(() => LLM.parseResponse(answer({ read: "Δ6" }), 1), /items/);
  assert.throws(() => LLM.parseResponse({ promptFeedback: { blockReason: "SAFETY" } }, 1), /SAFETY/);
});

test("説明にはマスの数と、渡したときだけ直前の宣言が入る", () => {
  const p = LLM.buildPrompt({ count: 7 });
  assert.ok(p.includes("table of 7") && p.includes("No.7"));
  assert.ok(!p.includes("just before"));
  assert.ok(LLM.buildPrompt({ count: 2, previous: "Δ5" }).includes('"Δ5"'));
});

test("ask はキーをヘッダーで送り、画像を inline_data に入れる。429 は status つきの例外", async () => {
  let seen;
  const ok = async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200, json: async () => answer({ items: [{ no: 1, read: "Π02", confidence: 0.7 }, { no: 2, read: "check", confidence: 0.9 }] }) }; };
  const r = await LLM.ask({ key: "K", model: "m-1", png: "AAAA", count: 2, fetchImpl: ok });
  assert.deepEqual(r.map(x => x.read), ["Π02", "check"]);
  assert.equal(seen.url, LLM.ENDPOINT + "m-1:generateContent");
  assert.equal(seen.opts.headers["x-goog-api-key"], "K");
  const body = JSON.parse(seen.opts.body);
  assert.equal(body.contents[0].parts[1].inline_data.data, "AAAA");
  assert.ok(body.contents[0].parts[0].text.includes("table of 2"));
  const limited = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "quota" } }) });
  await assert.rejects(LLM.ask({ key: "K", png: "A", count: 1, fetchImpl: limited }), e => e.status === 429);
  await assert.rejects(LLM.ask({ key: "", png: "A", count: 1, fetchImpl: ok }), /キー/);
});

test("表への分け方: 1 枚 16 件まで、なるべく同じ件数。前後の窓は前を多めに", () => {
  assert.deepEqual(LLM.chunks(42), [[0, 14], [14, 28], [28, 42]]);
  assert.deepEqual(LLM.chunks(16), [[0, 16]]);
  assert.deepEqual(LLM.chunks(3), [[0, 3]]);
  assert.deepEqual(LLM.windowAround(20, 42), [8, 24]);
  assert.deepEqual(LLM.windowAround(2, 42), [0, 16]);
  assert.deepEqual(LLM.windowAround(41, 42), [26, 42]);
  assert.deepEqual(LLM.windowAround(1, 3), [0, 3]);
});

test("表の中では全マス同じ縮尺。はみ出すときだけ縮め、小さな点は小さいまま", () => {
  const dot = [[{ x: 0, y: 0 }, { x: 0.2, y: 0.1 }]], digit = [[{ x: 0, y: 0 }, { x: 3, y: 6 }]], wide = [[{ x: 0, y: 0 }, { x: 40, y: 2 }]];
  assert.equal(LLM.sheetScale([dot, digit]), LLM.SHEET.unit);
  assert.ok(LLM.sheetScale([dot, wide]) < LLM.SHEET.unit);
  const k = LLM.sheetScale([dot, digit]);
  const d = LLM.placeCell(dot, k)[0];
  assert.ok(Math.abs(d[1][0] - d[0][0] - 0.2 * k) < 1e-9);
  for (const [x, y] of LLM.placeCell(wide, LLM.sheetScale([wide]))[0]) { assert.ok(x >= LLM.SHEET.pad - 1e-9 && x <= LLM.SHEET.cellW - LLM.SHEET.pad + 1e-9); assert.ok(y >= 0 && y <= LLM.SHEET.cellH); }
});
