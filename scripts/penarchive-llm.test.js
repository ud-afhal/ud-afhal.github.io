// 宣言を Gemini に読ませる（penarchive-llm.js）の試験。API は呼ばない（fetch を差し替える）。
// 実行: node --test scripts/penarchive-llm.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const LLM = require("../tools/penarchive-llm.js");

const answer = text => ({ candidates: [{ content: { parts: [{ text }] } }] });

test("答えの JSON から読み・確信度・理由を取り出す", () => {
  assert.deepEqual(LLM.parseResponse(answer('{"read":"Δ6","confidence":0.9,"note":"閉じた三角形"}')), { read: "Δ6", confidence: 0.9, note: "閉じた三角形" });
  assert.equal(LLM.parseResponse(answer('```json\n{"read":"Σ 01","confidence":2}\n```')).read, "Σ01");
  assert.equal(LLM.parseResponse(answer('{"read":"Σ01","confidence":2}')).confidence, 1);
  assert.equal(LLM.parseResponse(answer('{"read":"check","confidence":0.5}')).read, "check");
});

test("宣言の形でない答えや空の答えは例外にする", () => {
  assert.throws(() => LLM.parseResponse(answer('{"read":"A6","confidence":0.9}')), /宣言の形ではない/);
  assert.throws(() => LLM.parseResponse(answer("Δ6")), /JSON/);
  assert.throws(() => LLM.parseResponse({ promptFeedback: { blockReason: "SAFETY" } }), /SAFETY/);
});

test("直前の宣言は渡したときだけ説明に入る", () => {
  assert.ok(!LLM.buildPrompt().includes("previous declaration"));
  assert.ok(LLM.buildPrompt({ previous: "Δ5" }).includes('"Δ5"'));
});

test("ask はキーをヘッダーで送り、画像を inline_data に入れる。429 は status つきの例外", async () => {
  let seen;
  const ok = async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200, json: async () => answer('{"read":"Π02","confidence":0.7}') }; };
  const r = await LLM.ask({ key: "K", model: "m-1", png: "AAAA", prompt: "p", fetchImpl: ok });
  assert.equal(r.read, "Π02");
  assert.equal(seen.url, LLM.ENDPOINT + "m-1:generateContent");
  assert.equal(seen.opts.headers["x-goog-api-key"], "K");
  assert.ok(!seen.url.includes("K"));
  const body = JSON.parse(seen.opts.body);
  assert.equal(body.contents[0].parts[1].inline_data.data, "AAAA");
  const limited = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "quota" } }) });
  await assert.rejects(LLM.ask({ key: "K", png: "A", prompt: "p", fetchImpl: limited }), e => e.status === 429);
  await assert.rejects(LLM.ask({ key: "", png: "A", prompt: "p", fetchImpl: ok }), /キー/);
});

test("layout は線を余白つきで枠に収める", () => {
  const out = LLM.layout([[{ x: 0, y: 0 }, { x: 10, y: 5 }]], 512, 256, 28);
  for (const [x, y] of out[0]) { assert.ok(x >= 28 - 1e-9 && x <= 484 + 1e-9); assert.ok(y >= 28 - 1e-9 && y <= 228 + 1e-9); }
});
