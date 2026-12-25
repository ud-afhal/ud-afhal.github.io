// 「ここから新しいページ」（訂正 split）と、宣言の読み（訂正だけから決める）の試験。合成の筆跡だけを使う。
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

test("宣言をページで読まない: 訂正のない宣言は「まだ読みのない宣言」としてチェック扱いになり、要確認に出る", () => {
  const { S, mk, line, body, pause } = strokes();
  // 「1」「1」と読めそうな縦線の宣言。以前は見本照合で数字として読んでいた
  mk(line([110, 4], [110, 10]), 400); mk(line([114, 4], [114, 10]), 400);
  pause(5000); body(30, 3);
  const key = S[0].id;
  const r = organize(S, []);
  const e = r.notes.flatMap(n => n.manifest.events).find(x => x.key === key);
  assert.equal(e.read, "check");
  assert.equal(e.source, "paper");
  assert.ok(e.flags.includes("unread"), JSON.stringify(e));
  assert.equal(e.recognized, undefined);
  assert.equal(e.confidence, undefined);
  const q = r.notes.flatMap(n => n.manifest.pending).find(x => x.kind === "unread");
  assert.equal(q.anchor, key);
  // 読みを訂正すると、その読みで編成し、要確認は消える
  const r2 = organize(S, [{ command: key, read: "Δ01" }]);
  const e2 = r2.notes.flatMap(n => n.manifest.events).find(x => x.key === key);
  assert.equal(e2.read, "Δ01");
  assert.equal(e2.source, "corrected");
  assert.ok(!(e2.flags || []).includes("unread"));
  assert.ok(r2.notes.some(n => n.manifest.symbol === "Δ"));
  assert.ok(!r2.notes.flatMap(n => n.manifest.pending).some(x => x.kind === "unread"));
});

test("取り消し線のように見える画があっても、ページでは書き直しと判定しない（読みは訂正だけで決まる）", () => {
  const { S, mk, line, body, pause } = strokes();
  mk([[108, 3], [110.5, 3], [109, 7]]); mk(line([107.5, 5], [111.5, 5.2])); mk(line([113, 3], [113, 7]));
  pause(5000); body(30, 3);
  const key = S[0].id;
  const r = organize(S, []);
  const e = r.notes.flatMap(n => n.manifest.events).find(x => x.key === key);
  assert.equal(e.kind !== "ignored", true);
  assert.ok(!(e.flags || []).includes("rewrite"));
  assert.equal(e.alternatives, undefined);
  assert.equal(e.strokes.length, 3);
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
  assert.equal(c.recognized, undefined);
  assert.equal(c.strokes.length, 3);
  assert.deepEqual(Object.keys(c.strokes[0]), ["id", "x", "y", "dt", "f"]);
  assert.deepEqual(c.corrections, [{ command: key, read: "Σ01" }]);
  assert.ok(!files[0].json.includes("メモ") && !files[0].json.includes("秘密"));
  // 同じ入力からは同じ中身
  assert.equal(E.commandFiles({ notes: r.notes.map(n => n.manifest), strokes: strokesMap, rawOf, corrections: items })[0].json, files[0].json);
});

test("宣言のないまま紙のコードが変わったら要確認に出し、そこで分けると消える", () => {
  const { S, body, pause } = strokes();
  body(15, 3); pause(60000);
  const o = S.length; body(30, 6); pause(10000);
  const back = S.length; body(70, 4);
  for (let i = back; i < S.length; i++) S[i].page = { book: 1, page: 2 };
  const base = [{ before: S[o].id, write: "01" }];
  const q = organize(S, base).notes.flatMap(n => n.manifest.pending).filter(x => x.kind === "paperChange");
  assert.equal(q.length, 1);
  assert.equal(q[0].anchor, S[back].id);
  const r = organize(S, [...base, { before: S[back].id, split: true }]);
  assert.ok(!r.notes.flatMap(n => n.manifest.pending).some(x => x.kind === "paperChange"));
  // 宣言してから裏に移ったときは出さない
  const r2 = organize(S, [...base, { before: S[back].id, write: "2" }]);
  assert.ok(!r2.notes.flatMap(n => n.manifest.pending).some(x => x.kind === "paperChange"));
});

test("選んだページを、別のノートのページに重ねる（訂正 pageOf + into）", () => {
  const { S, body, pause } = strokes();
  const a = S.length; body(15, 4); pause(60000);
  const b = S.length; body(30, 5); pause(60000);
  const c = S.length; body(50, 3);
  const base = [{ before: S[a].id, write: "Δ01" }, { before: S[b].id, write: "Σ01" }, { before: S[c].id, split: true }];
  const pagesBy = r => Object.fromEntries(r.notes.filter(n => n.manifest.symbol).map(n => [n.manifest.symbol, n.manifest.pages.map(p => p.strokes.length)]));
  assert.deepEqual(pagesBy(organize(S, base)), { Δ: [4], Σ: [5, 3] });
  // Σ の 2 枚目（追記の宣言を書き忘れた分）を、Δ の 1 枚目に重ねる
  const r = organize(S, [...base, { pageOf: S[c].id, into: S[a].id }]);
  assert.deepEqual(pagesBy(r), { Δ: [7], Σ: [5] });
  assert.deepEqual(r.invalid, []);
});

test("宣言の確定の印（confirmed・confirmedThrough）は、編成を変えず、不正な訂正にもしない", () => {
  const { S, body, pause } = strokes();
  body(15, 3); pause(60000); body(30, 4);
  const a = organize(S, []), b = organize(S, [{ confirmed: "20261210-001" }, { confirmedThrough: "20261209-009" }]);
  assert.deepEqual(b.invalid, []);
  assert.deepEqual(b.notes.map(n => n.manifest.pages.map(p => p.strokes.length)), a.notes.map(n => n.manifest.pages.map(p => p.strokes.length)));
});

test("自信のない宣言の印（unsure）は、編成も commands/ も変えず、形が違えば不正な訂正にする", () => {
  const { S, mk, line, body, pause } = strokes();
  mk(line([113, 3], [113, 7])); pause(5000); body(30, 4);
  const key = S[0].id;
  const a = organize(S, []), b = organize(S, [{ unsure: key, reason: "1 か 7 か", candidates: ["7", "check", "none"] }]);
  assert.deepEqual(b.invalid, []);
  assert.deepEqual(b.notes.map(n => n.manifest.pages.map(p => p.strokes.length)), a.notes.map(n => n.manifest.pages.map(p => p.strokes.length)));
  const files = (r, corrections) => E.commandFiles({ notes: r.notes.map(n => n.manifest), strokes: new Map(S.map(s => [s.id, s])), rawOf: new Map(S.map(s => [s.id, "20261210-001"])), corrections });
  assert.deepEqual(files(b, [{ unsure: key }]), files(a, []));
  assert.equal(organize(S, [{ unsure: 3 }]).invalid.length, 1);
  assert.equal(organize(S, [{ unsure: key, candidates: ["x"] }]).invalid.length, 1);
});

test("アルファベットの記号: O・I のほかの大文字でもバインダを作り、ギリシャ文字のバインダとは別になる", () => {
  assert.equal(E.LATIN.length, 24);
  for (const x of E.SYMBOLS) assert.ok(E.isDeclaration(x + "01"), x);
  for (const v of ["O1", "I1", "a1", "A", "AB1", "1A"]) assert.ok(!E.isDeclaration(v), v);
  const { S, body, pause } = strokes();
  for (const y of [15, 30, 45, 60]) { body(y, 3); pause(60000); }
  const at = k => S[k * 3].id;
  const r = organize(S, [{ before: at(0), write: "D01" }, { before: at(1), write: "Δ01" }, { before: at(2), write: "D2" }, { before: at(3), write: "O1" }]);
  const of = s => r.notes.filter(n => n.manifest.symbol === s).map(n => n.manifest.pages.map(p => p.strokes.length));
  assert.deepEqual(of("Δ"), [[3]]);
  assert.equal(of("D").length, 1);
  assert.equal(of("D")[0].length, 2);
  assert.equal(r.notes.filter(n => n.manifest.kind === "lettered").length, 2);
});

test("前に Υ と書いた訂正は Y（ワイ）として扱い、Y と書いた宣言と同じバインダになる。ID・題名・ページは変わらない", () => {
  const { S, body, pause } = strokes();
  for (const y of [15, 30, 45, 60]) { body(y, 3); pause(60000); }
  const at = k => S[k * 3].id;
  const items = (a, b) => [{ before: at(0), write: a + "01" }, { before: at(1), write: a + "2" }, { before: at(2), write: b + "3" }, { before: at(3), symbol: a, newBinder: true }, { before: at(3), write: b + "01" }];
  const shape = r => r.notes.map(n => { const m = n.manifest; return [m.id, m.binder, m.symbol, m.title, m.pages.map(p => [p.id, p.number, p.strokes])]; });
  const old = organize(S, items("Υ", "Υ"));
  assert.deepEqual(old.invalid, []);
  assert.deepEqual(shape(old), shape(organize(S, items("Y", "Y"))));
  assert.deepEqual(shape(old), shape(organize(S, items("Υ", "Y"))));
  assert.deepEqual([...new Set(old.notes.map(n => n.manifest.symbol).filter(Boolean))], ["Y"]);
  assert.deepEqual(old.notes.flatMap(n => n.manifest.events).map(e => e.read).filter(v => /Υ/.test(v)), []);
  // 付けた題名は、記号を替えても残る
  const b = old.notes.find(n => n.manifest.symbol === "Y").manifest.binder;
  const named = organize(S, [...items("Υ", "Y"), { binder: b, title: "集合論" }]);
  assert.equal(named.notes.find(n => n.manifest.binder === b).manifest.binderTitle, "集合論");
});
