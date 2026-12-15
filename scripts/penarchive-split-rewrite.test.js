// 「ここから新しいページ」（訂正 split）と、書き直しと判定した宣言の要確認の試験。合成の筆跡だけを使う。
// 実行: node --test scripts/penarchive-split-rewrite.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../tools/penarchive-engine.js");

function strokes() {
  let seq = 0, t = Date.UTC(2026, 11, 10, 1, 0, 0);
  const S = [];
  const mk = (pts, gap = 1500) => { seq++; t += gap; S.push({ id: E.StrokeKey.time(t) + "-" + String(seq).padStart(4, "0"),
    x: pts.map(p => Math.round(p[0] * 100)), y: pts.map(p => Math.round(p[1] * 100)), dt: pts.map((_, i) => (i ? 20 : 0)), f: pts.map(() => 500), page: { book: 1, page: 1 } }); };
  const line = (a, b) => Array.from({ length: 11 }, (_, k) => [a[0] + (b[0] - a[0]) * k / 10, a[1] + (b[1] - a[1]) * k / 10]);
  const body = (y, n) => { for (let i = 0; i < n; i++) mk(line([20 + i * 8, y], [26 + i * 8, y + 3])); };
  const pause = ms => { t += ms; };
  return { S, mk, line, body, pause };
}
const organize = (S, items) => E.organize({ raws: [{ strokes: S }], corrections: { items }, pins: { frozen: [], sent: [] }, settings: {}, templates: { templates: [] }, timeZone: "Asia/Tokyo" });
const pagesOf = (r, kind) => r.notes.find(n => n.manifest.kind === kind).manifest.pages.map(p => p.strokes.length);

test("別のノートへ移したページを分けると、分けた後半も移した先に残る", () => {
  const { S, body, pause } = strokes();
  body(15, 3); pause(60000);
  const o = S.length; body(30, 6); pause(60000); body(50, 6);
  const id = k => S[o + k].id;
  const base = [{ before: id(0), write: "01" }, { before: id(6), write: "2" }, { pageOf: id(0), note: "misc-2026-12" }];
  assert.deepEqual(pagesOf(organize(S, base), "misc"), [3, 6]);
  const r = organize(S, [...base, { before: id(2), split: true }]);
  assert.deepEqual(pagesOf(r, "misc"), [3, 2, 4]);
  assert.deepEqual(pagesOf(r, "plain"), [6]);
  // 分けてから前半だけを移したときは、後半はもとのノートに残る
  const r2 = organize(S, [{ before: id(0), write: "01" }, { before: id(6), write: "2" }, { before: id(2), split: true }, { pageOf: id(0), note: "misc-2026-12" }]);
  assert.deepEqual(pagesOf(r2, "misc"), [3, 2]);
  assert.deepEqual(pagesOf(r2, "plain"), [4, 6]);
});

test("取り消し線で書き直したと判定した宣言は要確認に出て、ほかの読みの候補を持つ", () => {
  const { S, mk, line, body, pause } = strokes();
  mk([[108, 3], [110.5, 3], [109, 7]]); mk(line([107.5, 5], [111.5, 5.2])); mk(line([113, 3], [113, 7]));
  pause(5000); body(30, 3);
  const key = S[0].id;
  const r = organize(S, []);
  const events = r.notes.flatMap(n => n.manifest.events);
  const e = events.find(x => x.key === key);
  assert.ok(e.flags.includes("rewrite"), JSON.stringify(e));
  const q = r.notes.flatMap(n => n.manifest.pending).find(x => x.kind === "rewrite");
  assert.equal(q.anchor, key);
  assert.ok(q.alternatives.length >= 1);
  // 読みを直すと（記号を替える）、その読みで編成し、要確認は消える
  const r2 = organize(S, [{ command: key, read: "Δ" + (e.read === "check" ? "1" : e.read) }]);
  assert.ok(r2.notes.some(n => n.manifest.symbol === "Δ"));
  assert.ok(!r2.notes.flatMap(n => n.manifest.pending).some(x => x.kind === "rewrite"));
});

test("前後の番号を手がかりにする: 形が近ければ直前 +1 の番号と読み、確信度が低くてもチェックにしない", () => {
  const { S, mk, body, pause } = strokes();
  const arc = (cx, cy, rx, ry, a0, a1, n = 16) => Array.from({ length: n + 1 }, (_, k) => { const a = (a0 + (a1 - a0) * k / n) * Math.PI / 180; return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]; });
  body(30, 4); pause(60000);
  mk(arc(0.5, 0.3, 0.4, 0.3, 200, 360).concat([[0.2, 1], [0.9, 1]]).map(([x, y]) => [109 + x * 3, 3 + y * 5]));   // 崩れた「2」（形だけでは 1 に近い）
  pause(5000); body(50, 4);
  const run = margin => E.organize({ raws: [{ strokes: S }], corrections: { items: [{ before: S[0].id, write: "01" }] }, pins: { frozen: [], sent: [] }, settings: { digitContextMargin: margin }, templates: { templates: [] }, timeZone: "Asia/Tokyo" });
  const on = run(0.6), off = run(0);
  assert.deepEqual(on.readLog.map(r => [r.shape, r.auto]), [["1", "2"]]);
  assert.deepEqual(on.notes.find(n => n.manifest.kind === "plain").manifest.pages.map(p => p.number), ["1", "2"]);
  const e = on.notes.flatMap(n => n.manifest.events).find(x => x.source === "paper");
  assert.ok(e.alternatives.includes("1"));
  assert.equal(off.readLog[0].auto, "1");
  assert.equal(off.notes.find(n => n.manifest.kind === "plain").manifest.pages.length, 1);   // 使わなければ今までどおり（チェック扱い）
});

// 宣言の向きを、宣言そのものの書き順（字を並べた向き）で決める
function declOrder(xs, { stroke = "down", gapBefore = 0 } = {}) {
  const { S, mk, line, body, pause } = strokes();
  xs.forEach((x, i) => { if (i === 1 && gapBefore) pause(gapBefore); mk(stroke === "down" ? line([x, 4], [x, 10]) : line([x, 10], [x, 4]), 400); });
  pause(3000); body(30, 6);
  return organize(S, []).notes.flatMap(n => n.manifest.events).find(e => e.source !== "virtual");
}

test("宣言の字を左から右へ並べていれば 0°、右から左へ並べていれば逆さま（180°）と決める", () => {
  assert.equal(declOrder([110, 114, 118]).rotation, 0);
  assert.equal(declOrder([118, 114, 110], { stroke: "up" }).rotation, 180);
});

test("字が 1 つだけ（並びがない）なら書き順では決めず、本文の動きで決める", () => {
  assert.equal(declOrder([114], { stroke: "up" }).rotation, 0);
});

test("5 秒以上あいた前の回は、並びの向きに使わない（最後の回だけで決める）", () => {
  // 前の回に 1 画、間をあけて、最後の回で右から左へ 2 画
  assert.equal(declOrder([110, 118, 114], { stroke: "up", gapBefore: 8000 }).rotation, 180);
});

test("宣言の筆跡の書き出し: 取り込みごとに、宣言の画・読み・その宣言を指す訂正だけを入れる", () => {
  const { S, mk, line, body, pause } = strokes();
  [110, 114, 118].forEach(x => mk(line([x, 4], [x, 10]), 400));
  pause(3000); body(30, 6);
  const key = S[0].id;
  const items = [{ command: key, read: "Σ01", memo: "個人的なメモ" }, { pageOf: S[5].id, note: "秘密のノート" }];
  const r = organize(S, items);
  const strokesMap = new Map(S.map(s => [s.id, s])), rawOf = new Map(S.map((s, i) => [s.id, i < 3 ? "20261210-001" : "20261210-002"]));
  const files = E.commandFiles({ notes: r.notes.map(n => n.manifest), strokes: strokesMap, rawOf, corrections: items });
  assert.deepEqual(files.map(f => f.path), ["commands/20261210-001.json"]);
  const o = JSON.parse(files[0].json);
  assert.equal(o.format, "penarchive-commands");
  assert.equal(o.raw, "raw/20261210-001.json");
  assert.equal(o.commands.length, 1);
  const c = o.commands[0];
  assert.equal(c.key, key);
  assert.equal(c.read, "Σ01");
  assert.equal(c.recognized, "111");
  assert.equal(c.strokes.length, 3);
  assert.deepEqual(Object.keys(c.strokes[0]), ["id", "x", "y", "dt", "f"]);
  assert.deepEqual(c.corrections, [{ command: key, read: "Σ01" }]);
  assert.ok(!files[0].json.includes("メモ") && !files[0].json.includes("秘密"));
  // 同じ入力からは同じ中身
  assert.equal(E.commandFiles({ notes: r.notes.map(n => n.manifest), strokes: strokesMap, rawOf, corrections: items })[0].json, files[0].json);
});
