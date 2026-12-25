// 宣言を表にまとめて Gemini に読ませる（penarchive-llm.js）の試験。API は呼ばない（fetch を差し替える）。
// 実行: node --test scripts/penarchive-llm.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const LLM = require("../tools/penarchive-llm.js");

const answer = o => ({ candidates: [{ content: { parts: [{ text: typeof o === "string" ? o : JSON.stringify(o) }] } }] });

test("番号をキーにした答えを、番号の順の配列にする（抜け・形の違う答え・自信なしの印）", () => {
  const r = LLM.parseResponse(answer({ "3": "Δ6", "1": "Σ 01", "4": "O6", "5": "Π02?", "9": "1" }), 5);
  assert.deepEqual(r[0], { read: "Σ01", sure: true });
  assert.match(r[1].error, /番号がありません/);
  assert.deepEqual(r[2], { read: "Δ6", sure: true });
  assert.match(r[3].error, /宣言の形ではない/);
  assert.deepEqual(r[4], { read: "Π02", sure: false });
  assert.deepEqual(LLM.parseResponse(answer('```json\n{"1":"check？"}\n```'), 1)[0], { read: "check", sure: false });
});

test("答え全体が読めないときは例外にする", () => {
  assert.throws(() => LLM.parseResponse(answer("Δ6"), 1), /JSON/);
  assert.throws(() => LLM.parseResponse(answer(["Δ6"]), 1), /形/);
  assert.throws(() => LLM.parseResponse({ promptFeedback: { blockReason: "SAFETY" } }, 1), /SAFETY/);
});

test("答えの形は 1〜count をすべて必須のキーにする", () => {
  const sc = LLM.schema(3);
  assert.deepEqual(sc.required, ["1", "2", "3"]);
  assert.equal(sc.properties["2"].type, "STRING");
});

test("説明にはマスの数と、渡したときだけ直前の宣言が入る", () => {
  const p = LLM.buildPrompt({ count: 7 });
  assert.ok(p.includes("table of 7") && p.includes("No.7") && p.includes('"1" to "7"'));
  assert.ok(!p.includes("just before"));
  assert.ok(LLM.buildPrompt({ count: 2, previous: "Δ5" }).includes('"Δ5"'));
});

test("ask はキーをヘッダーで送り、画像を inline_data に入れる。429 は status つきの例外", async () => {
  let seen;
  const ok = async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200, json: async () => answer({ "1": "Π02", "2": "check?" }) }; };
  const r = await LLM.ask({ key: "K", model: "m-1", png: "AAAA", count: 2, fetchImpl: ok });
  assert.deepEqual(r.map(x => x.read), ["Π02", "check"]);
  assert.equal(seen.url, LLM.ENDPOINT + "m-1:generateContent");
  assert.equal(seen.opts.headers["x-goog-api-key"], "K");
  const body = JSON.parse(seen.opts.body);
  assert.equal(body.contents[0].parts[1].inline_data.data, "AAAA");
  assert.ok(body.contents[0].parts[0].text.includes("table of 2"));
  assert.deepEqual(body.generationConfig.responseSchema.required, ["1", "2"]);
  assert.deepEqual(body.contents[0].parts[1].mediaResolution, { level: "media_resolution_high" });
  assert.equal(r.resolution, "high");
  const limited = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "quota" } }) });
  await assert.rejects(LLM.ask({ key: "K", png: "A", count: 1, fetchImpl: limited, sleep: async () => {} }), e => e.status === 429 && /上限/.test(e.message));
  await assert.rejects(LLM.ask({ key: "", png: "A", count: 1, fetchImpl: ok }), /キー/);
});

test("表への分け方: 上限まで 1 枚、超えたらなるべく同じ件数。前後の窓は前を多めに", () => {
  assert.deepEqual(LLM.chunks(42), [[0, 42]]);
  assert.deepEqual(LLM.chunks(42, 16), [[0, 14], [14, 28], [28, 42]]);
  assert.deepEqual(LLM.chunks(100), [[0, 50], [50, 100]]);
  assert.deepEqual(LLM.windowAround(20, 42, 16), [8, 24]);
  assert.deepEqual(LLM.windowAround(2, 42, 16), [0, 16]);
  assert.deepEqual(LLM.windowAround(41, 42, 16), [26, 42]);
  assert.deepEqual(LLM.windowAround(20, 42), [0, 42]);
});

test("件数が少ないほどマスを大きく描く", () => {
  assert.equal(LLM.layoutFor(3).cellW, 256);
  assert.equal(LLM.layoutFor(16).cellW, 256);
  assert.equal(LLM.layoutFor(17).cellW, 192);
  assert.equal(LLM.layoutFor(42).cols, 6);
  assert.deepEqual(LLM.sheetSize(64), { cols: 8, rows: 8, width: 1024, height: 640 });
  assert.deepEqual(LLM.sheetSize(3), { cols: 3, rows: 1, width: 768, height: 152 });
});

test("表の中では全マス同じ縮尺。はみ出すときだけ縮め、小さな点は小さいまま", () => {
  const dot = [[{ x: 0, y: 0 }, { x: 0.2, y: 0.1 }]], digit = [[{ x: 0, y: 0 }, { x: 3, y: 6 }]], wide = [[{ x: 0, y: 0 }, { x: 40, y: 2 }]];
  assert.equal(LLM.sheetScale([dot, digit], LLM.SHEET), LLM.SHEET.unit);
  assert.ok(LLM.sheetScale([dot, wide], LLM.SHEET) < LLM.SHEET.unit);
  const k = LLM.sheetScale([dot, digit], LLM.SHEET);
  const d = LLM.placeCell(dot, k, LLM.SHEET)[0];
  assert.ok(Math.abs(d[1][0] - d[0][0] - 0.2 * k) < 1e-9);
  for (const [x, y] of LLM.placeCell(wide, LLM.sheetScale([wide], LLM.SHEET), LLM.SHEET)[0]) { assert.ok(x >= LLM.SHEET.pad - 1e-9 && x <= LLM.SHEET.cellW - LLM.SHEET.pad + 1e-9); assert.ok(y >= 0 && y <= LLM.SHEET.cellH); }
});

test("解像度の指定を受け付けないモデルでは、指定を外して 1 回だけ聞き直す", async () => {
  const bodies = [];
  const f = async (url, opts) => {
    const b = JSON.parse(opts.body); bodies.push(b);
    if (b.contents[0].parts[1].mediaResolution) return { ok: false, status: 400, json: async () => ({ error: { message: "Invalid JSON payload: Unknown name \"mediaResolution\"" } }) };
    return { ok: true, status: 200, json: async () => answer({ "1": "Γ2" }) };
  };
  const r = await LLM.ask({ key: "K", png: "A", count: 1, fetchImpl: f });
  assert.equal(bodies.length, 2);
  assert.equal(r[0].read, "Γ2");
  assert.equal(r.resolution, "");
});

test("読む宣言を、前後の宣言を含む表の範囲にまとめる（1 枚に入るものは 1 回）", () => {
  assert.deepEqual(LLM.windowsFor([3, 5, 20, 40], 42, 16), [[0, 16], [8, 24], [26, 42]]);
  assert.deepEqual(LLM.windowsFor([41, 40], 42, 16), [[26, 42]]);
  assert.deepEqual(LLM.windowsFor([3, 40], 42), [[0, 42]]);
  assert.deepEqual(LLM.windowsFor([], 42), []);
});

const res = (status, body) => ({ ok: status === 200, status, headers: { get: () => null }, json: async () => body });

test("503 は間隔を広げて聞き直し、通ればそのモデルの答えを返す", async () => {
  const waits = [], calls = [];
  let n = 0;
  const f = async url => { calls.push(url); return ++n < 3 ? res(503, { error: { message: "high demand" } }) : res(200, answer({ "1": "Δ7" })); };
  const r = await LLM.ask({ key: "K", model: "main", png: "A", count: 1, fetchImpl: f, sleep: async ms => waits.push(ms) });
  assert.equal(r[0].read, "Δ7");
  assert.equal(r.model, "main");
  assert.deepEqual(waits, LLM.RETRY_DELAYS_MS.slice(0, 2));
  assert.ok(calls.every(u => u.includes("/main:")));
});

test("聞き直しても駄目なら予備のモデルに切り替える。サーバーが示した待ち時間は守る", async () => {
  const waits = [], used = [];
  const f = async url => {
    const m = url.match(/models\/([^:]+):/)[1]; used.push(m);
    if (m === "main") return res(429, { error: { message: "quota", details: [{ retryDelay: "20s" }] } });
    return res(200, answer({ "1": "Π02" }));
  };
  const r = await LLM.ask({ key: "K", model: "main", fallbacks: ["spare"], png: "A", count: 1, fetchImpl: f, sleep: async ms => waits.push(ms) });
  assert.equal(r.model, "spare");
  assert.equal(r[0].read, "Π02");
  assert.equal(used.filter(m => m === "main").length, LLM.RETRY_DELAYS_MS.length + 1);
  assert.ok(waits.every(w => w >= 20000));
});

test("キーの誤り（400・403）は聞き直さず、予備のモデルにも切り替えない。404 のモデルは飛ばす。通信の失敗は聞き直す", async () => {
  let calls = 0;
  const bad = async () => { calls++; return res(403, { error: { message: "API key not valid" } }); };
  await assert.rejects(LLM.ask({ key: "K", fallbacks: ["spare"], png: "A", count: 1, fetchImpl: bad, sleep: async () => {} }), e => e.status === 403);
  assert.equal(calls, 1);
  const missing = async url => url.includes("/gone:") ? res(404, { error: { message: "not found" } }) : res(200, answer({ "1": "3" }));
  assert.equal((await LLM.ask({ key: "K", model: "gone", fallbacks: ["ok"], png: "A", count: 1, fetchImpl: missing, sleep: async () => {} })).model, "ok");
  let k = 0;
  const flaky = async () => { if (k++ === 0) throw new TypeError("Failed to fetch"); return res(200, answer({ "1": "check" })); };
  assert.equal((await LLM.ask({ key: "K", png: "A", count: 1, fetchImpl: flaky, sleep: async () => {} }))[0].read, "check");
});

test("答えが返ってこないときは打ち切り、通信の失敗として聞き直す", async () => {
  let k = 0;
  const hang = async (url, opts) => {
    if (k++ === 0) return new Promise((_, rej) => opts.signal.addEventListener("abort", () => rej(new TypeError("Load failed"))));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => answer({ "1": "Γ3" }) };
  };
  const r = await LLM.ask({ key: "K", png: "A", count: 1, fetchImpl: hang, sleep: async () => {}, timeoutMs: 20 });
  assert.equal(r[0].read, "Γ3");
  assert.equal(k, 2);
  const dead = async () => { throw new TypeError("Load failed"); };
  await assert.rejects(LLM.ask({ key: "K", fallbacks: [], png: "A", count: 1, fetchImpl: dead, sleep: async () => {} }), e => e.status === 0 && /Load failed/.test(e.message) && /不安定/.test(e.message));
});

test("向きが違うマス（!）は turned にし、回した表の答えから読みを選ぶ", () => {
  const r = LLM.parseResponse(answer({ "1": "!", "2": "Δ7" }), 2);
  assert.deepEqual(r[0], { turned: true });
  assert.equal(r[1].read, "Δ7");
  // 2 件 × 3 通り（180・90・270）
  const t = LLM.parseResponse(answer({ "1": "Σ3", "2": "!", "3": "!", "4": "!", "5": "4?", "6": "!" }), 6);
  assert.deepEqual(LLM.pickTurns(t, 2), [{ read: "Σ3", sure: true, turn: 180 }, { read: "4", sure: false, turn: 90 }]);
  const none = LLM.parseResponse(answer({ "1": "!", "2": "!", "3": "!" }), 3);
  assert.match(LLM.pickTurns(none, 1)[0].error, /向き/);
  // 自信ありの読みが 2 つの向きで食い違うときは、自信ありにしない
  const two = LLM.parseResponse(answer({ "1": "Σ3", "2": "!", "3": "Ω3" }), 3);
  assert.equal(LLM.pickTurns(two, 1)[0].sure, false);
});

test("向きを確かめる表の説明は、組の数と ! の使い方を書く。ふだんの説明も ! を知らせる", () => {
  const p = LLM.buildPrompt({ count: 6, turns: 3 });
  assert.ok(p.includes("groups of 3") && p.includes('"!"') && p.includes('"1" to "6"'));
  assert.ok(LLM.buildPrompt({ count: 4 }).includes('answer "!"'));
  assert.equal(LLM.DEFAULT_MODEL, "gemini-3.8-flash");
  assert.ok(LLM.DEFAULT_FALLBACKS.length && LLM.DEFAULT_FALLBACKS.every(m => /flash/.test(m) && !LLM.isLite(m)));
});

test("5 秒以上の間で回に分け、最後の回より前の画に印を付ける", () => {
  const T = (s, e) => ({ start: s, end: e });
  assert.deepEqual(LLM.earlierFlags([T(0, 300), T(800, 1000), T(7000, 7300), T(7600, 7800)]), [true, true, false, false]);
  assert.deepEqual(LLM.earlierFlags([T(0, 300), T(800, 1000)]), [false, false]);
  assert.deepEqual(LLM.earlierFlags([T(0, 300), T(6000, 6100), T(20000, 20100)]), [true, true, false]);
  assert.deepEqual(LLM.earlierFlags([]), []);
});

test("灰色の回の答え（前の回>最後の回）を読む", () => {
  const r = LLM.parseResponse(answer({ "1": "Σ5>Δ01", "2": "x>Δ2", "3": "Δ3>Δ3", "4": "none>Δ4", "5": "Σ5?>Δ01", "6": "a>b>c", "7": "Σ5>Q" }), 7);
  assert.deepEqual(r[0], { read: "Δ01", sure: true, earlier: "Σ5" });
  assert.deepEqual(r[1], { read: "Δ2", sure: true, earlier: null, cancelled: true });
  assert.deepEqual(r[2], { read: "Δ3", sure: true, earlier: null });
  assert.deepEqual(r[3], { read: "Δ4", sure: true });
  assert.deepEqual(r[4], { read: "Δ01", sure: false, earlier: "Σ5" });
  assert.ok(r[5].error && r[6].error);
});

test("灰色の画がある表のときだけ、灰色の読み方を説明する", () => {
  assert.doesNotMatch(LLM.buildPrompt({ count: 4 }), /Gray strokes/);
  const p = LLM.buildPrompt({ count: 4, gray: true });
  assert.match(p, /Gray strokes/);
  assert.match(p, /"Σ5>Δ01"/);
  assert.match(p, /"x>Δ01"/);
});

test("placeCell は灰色の印を保つ", () => {
  const a = [{ x: 0, y: 0 }, { x: 1, y: 1 }], b = [{ x: 2, y: 0 }, { x: 3, y: 1 }];
  a.gray = true;
  const out = LLM.placeCell([a, b], 10);
  assert.equal(out[0].gray, true);
  assert.equal(out[1].gray, undefined);
});

test("アルファベットの記号: O・I・Y のほかの大文字を読みとして受け取る。Y は Υ とみなす", () => {
  const E = require("../tools/penarchive-engine.js");
  const r = LLM.parseResponse(answer({ "1": "A01", "2": "D1?", "3": "I3", "4": "Y4", "5": "X3>Z2", "6": "x>B8", "7": "a3" }), 7);
  assert.deepEqual(r[0], { read: "A01", sure: true });
  assert.deepEqual(r[1], { read: "D1", sure: false });
  assert.match(r[2].error, /宣言の形ではない/);
  assert.deepEqual(r[3], { read: "Υ4", sure: true });
  assert.deepEqual(r[4], { read: "Z2", sure: true, earlier: "X3" });
  assert.deepEqual(r[5], { read: "B8", sure: true, earlier: null, cancelled: true });
  assert.match(r[6].error, /宣言の形ではない/);
  // 説明に出す記号は、編成エンジンが受け取る記号と同じ
  for (const p of [LLM.buildPrompt({ count: 1 }), LLM.buildPrompt({ count: 3, turns: 3 })])
    assert.ok(p.includes(E.GREEK.join(" ")) && p.includes(E.LATIN.join(" ")));
});
