// tools/penarchive-vault.js の試験（合成データだけを使う）。実行: node --test scripts/penarchive-vault/
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const V = require(path.join(__dirname, "..", "..", "tools", "penarchive-vault.js"));

const PASS = "ちいさな 公理と 大きな 基数";
const FAST = 100000;   // 試験を速くするため最小の回数にする
const make = (o = {}) => V.createVault({ passphrase: PASS, iterations: FAST, now: new Date("2026-12-09T00:00:00Z"), ...o });
const synthRaw = JSON.stringify({ id: "20261209-001", importedAt: "2026-12-09T00:00:00Z", source: "offline", strokes: [{ id: "1765238400000-0", x: [100, 200], y: [300, 400], f: [500, 500], dt: [0, 10] }], timeZone: "Asia/Tokyo", version: 2 });

test("作った vault.json には主鍵もパスフレーズも平文で入らない", async () => {
  const { file, recoveryCode } = await make();
  const text = JSON.stringify(file);
  assert.equal(file.format, "penarchive-vault");
  assert.equal(file.requireEncrypted, false);
  assert.deepEqual(file.slots.map(s => s.kind), ["passphrase", "recovery"]);
  assert.ok(!text.includes(PASS) && !text.includes(recoveryCode.replace(/-/g, "")));
  assert.match(recoveryCode, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  V.parseVaultFile(text);
});

test("短いパスフレーズは受け付けない", async () => {
  await assert.rejects(V.createVault({ passphrase: "short", iterations: FAST }), e => e.code === "weak");
});

test("封じて開くと元に戻る（文字列・バイト列）", async () => {
  const { session } = await make();
  const env = await V.seal(session, "raw/20261209-001.json", synthRaw);
  assert.ok(V.isEnvelopeText(env));
  assert.ok(!env.includes("strokes") && !env.includes("1765238400000"));
  assert.equal(await V.open(session, "raw/20261209-001.json", env), synthRaw);
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 255, 1, 2]);
  const envB = await V.seal(session, "documents/d1/original.pdf", pdf);
  assert.deepEqual(await V.open(session, "documents/d1/original.pdf", envB), pdf);
  assert.ok(V.isEnvelopeBytes(new TextEncoder().encode(envB)));
});

test("同じ中身でも毎回ちがう暗号文になる（IV が乱数）", async () => {
  const { session } = await make();
  assert.notEqual(await V.seal(session, "a.json", "x"), await V.seal(session, "a.json", "x"));
});

test("パスフレーズでも回復コードでも開け、どちらでも同じ鍵になる", async () => {
  const { file, session, recoveryCode } = await make();
  const env = await V.seal(session, "corrections.json", "{}");
  const s1 = await V.unlock(file, PASS);
  const s2 = await V.unlock(file, recoveryCode.toLowerCase().replace(/-/g, " "));   // 書き写しの揺れに寛容
  assert.equal(await V.open(s1, "corrections.json", env), "{}");
  assert.equal(await V.open(s2, "corrections.json", env), "{}");
  // 全角で入れても同じ（NFKC）
  const { file: f2 } = await V.createVault({ passphrase: "passphrase-1234", iterations: FAST });
  await V.unlock(f2, "ｐａｓｓｐｈｒａｓｅ－１２３４");
});

test("違うパスフレーズでは開けない", async () => {
  const { file } = await make();
  await assert.rejects(V.unlock(file, PASS + "x"), e => e.code === "wrong-secret");
});

test("別のパスに移したファイル・書き換えたファイル・別の鍵のファイルは開けない", async () => {
  const { session } = await make();
  const { session: other } = await make();
  const env = await V.seal(session, "Γ/ノート1/manifest.json", "{\"id\":1}");
  await assert.rejects(V.open(session, "Δ/ノート1/manifest.json", env), e => e.code === "tampered");
  const e = JSON.parse(env); const d = Buffer.from(e.data, "base64"); d[0] ^= 1; e.data = d.toString("base64");
  await assert.rejects(V.open(session, "Γ/ノート1/manifest.json", JSON.stringify(e)), x => x.code === "tampered");
  await assert.rejects(V.open(other, "Γ/ノート1/manifest.json", env), x => x.code === "other-key");
  // パスの NFC/NFD の違いは同じパスとみなす（GitHub の木の上の表記ゆれ）
  assert.equal(await V.open(session, "Γ/ノート1/manifest.json".normalize("NFD"), env), "{\"id\":1}");
});

test("繰り返し回数を下げた vault.json は受け付けない", async () => {
  const { file } = await make();
  const weak = { ...file, slots: file.slots.map(s => ({ ...s, kdf: { ...s.kdf, iterations: 1000 } })) };
  await assert.rejects(V.unlock(weak, PASS), e => e.code === "format");
});

test("パスフレーズを変えても中身は暗号化し直さずに読める。古いパスフレーズは使えなくなる", async () => {
  const { file, session } = await make();
  const env = await V.seal(session, "pins.json", "{\"a\":1}");
  const { file: f2, recoveryCode } = await V.rewrap(file, PASS, { passphrase: "あたらしい パスフレーズ です", recovery: true, iterations: FAST });
  assert.equal(f2.keyId, file.keyId);
  assert.equal(await V.open(await V.unlock(f2, "あたらしい パスフレーズ です"), "pins.json", env), "{\"a\":1}");
  assert.equal(await V.open(await V.unlock(f2, recoveryCode), "pins.json", env), "{\"a\":1}");
  await assert.rejects(V.unlock(f2, PASS), e => e.code === "wrong-secret");
});

test("readText: vault のないライブラリではそのまま返す（今までと同じ）", async () => {
  assert.equal(await V.readText({ file: null }, "corrections.json", "{\"items\":[]}"), "{\"items\":[]}");
  assert.equal(await V.readText(null, "x.json", "abc"), "abc");
  const { session } = await make();
  const env = await V.seal(session, "x.json", "abc");
  await assert.rejects(V.readText({ file: null }, "x.json", env), e => e.code === "no-vault");
});

test("readText: 移行の途中は平文も読み、移行が済んだら平文を拒む", async () => {
  const { file, session } = await make();
  const vault = { file, session };
  const env = await V.seal(session, "settings.json", "{\"s\":1}");
  assert.equal(await V.readText(vault, "settings.json", env), "{\"s\":1}");
  assert.equal(await V.readText(vault, "settings.json", "{\"plain\":1}"), "{\"plain\":1}");
  const strict = { file: { ...file, requireEncrypted: true }, session };
  await assert.rejects(V.readText(strict, "settings.json", "{\"plain\":1}"), e => e.code === "plaintext");
  assert.equal(await V.readText(strict, "vault.json", JSON.stringify(file)), JSON.stringify(file));
});

test("readBytes: 平文の PDF はそのまま、封筒は開く", async () => {
  const { file, session } = await make();
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 9, 9]);
  assert.equal(await V.readBytes({ file: null }, "documents/a/original.pdf", pdf), pdf);
  const env = new TextEncoder().encode(await V.seal(session, "documents/a/original.pdf", pdf));
  assert.deepEqual(await V.readBytes({ file, session }, "documents/a/original.pdf", env), pdf);
});

// ---------- 書き込みの見張り ----------
const TREES = "/repos/o/r/git/trees", COMMITS = "/repos/o/r/git/commits", BLOBS = "/repos/o/r/git/blobs", REF = "/repos/o/r/git/refs/heads/main";

test("guardWrite: vault のないライブラリでは何も変えない", async () => {
  const opts = { method: "POST", body: JSON.stringify({ base_tree: "t", tree: [{ path: "raw/a.json", mode: "100644", type: "blob", content: synthRaw }] }) };
  assert.equal(await V.guardWrite({ file: null }, TREES, opts), opts);
  assert.equal(await V.guardWrite(null, COMMITS, opts), opts);
});

test("guardWrite: 木の中身をすべて封筒にし、削除と vault.json はそのまま", async () => {
  const { file, session } = await make();
  const vault = { file, session };
  const tree = [
    { path: "raw/20261209-001.json", mode: "100644", type: "blob", content: synthRaw },
    { path: "Γ/講演メモ/manifest.json", mode: "100644", type: "blob", content: "{\"title\":\"講演メモ\"}" },
    { path: "old/manifest.json", mode: "100644", type: "blob", sha: null },
    { path: "vault.json", mode: "100644", type: "blob", content: JSON.stringify(file) },
  ];
  const out = JSON.parse((await V.guardWrite(vault, TREES, { method: "POST", body: JSON.stringify({ base_tree: "t", tree }) })).body);
  assert.equal(out.base_tree, "t");
  assert.ok(V.isEnvelopeText(out.tree[0].content) && V.isEnvelopeText(out.tree[1].content));
  assert.ok(!out.tree[1].content.includes("講演メモ"));
  assert.equal(await V.open(session, "raw/20261209-001.json", out.tree[0].content), synthRaw);
  assert.deepEqual(out.tree[2], tree[2]);
  assert.equal(out.tree[3].content, tree[3].content);
  // 封じたものをもう一度通しても二重にしない
  const again = JSON.parse((await V.guardWrite(vault, TREES, { method: "POST", body: JSON.stringify({ tree: out.tree.slice(0, 1) }) })).body);
  assert.equal(again.tree[0].content, out.tree[0].content);
  // 別のパスで封じた封筒は通さない
  await assert.rejects(V.guardWrite(vault, TREES, { method: "POST", body: JSON.stringify({ tree: [{ ...out.tree[0], path: "raw/other.json" }] }) }), e => e.code === "tampered");
});

test("guardWrite: コミットのメッセージを中立にし、平文の blob と想定外の書き込みを止める", async () => {
  const { file, session } = await make();
  const vault = { file, session };
  const c = JSON.parse((await V.guardWrite(vault, COMMITS, { method: "POST", body: JSON.stringify({ message: "取り込み 20261209-001: Stroke 12", tree: "x", parents: ["p"] }) })).body);
  assert.equal(c.message, V.NEUTRAL_MESSAGE); assert.deepEqual(c.parents, ["p"]);
  await assert.rejects(V.guardWrite(vault, BLOBS, { method: "POST", body: JSON.stringify({ content: Buffer.from("%PDF").toString("base64"), encoding: "base64" }) }), e => e.code === "plaintext");
  const env = await V.seal(session, "documents/a/original.pdf", new Uint8Array([1, 2]));
  await V.guardWrite(vault, BLOBS, { method: "POST", body: JSON.stringify({ content: Buffer.from(env).toString("base64"), encoding: "base64" }) });
  await V.guardWrite(vault, REF, { method: "PATCH", body: JSON.stringify({ sha: "c", force: false }) });
  await assert.rejects(V.guardWrite(vault, "/repos/o/r/contents/x.json", { method: "PUT", body: "{}" }), e => e.code === "plaintext");
  assert.ok(await V.guardWrite(vault, "/repos/o/r/git/trees/abc?recursive=1", {}));   // 読むだけなら素通し
});

test("guardWrite: 鍵が開いていなければ書かない", async () => {
  const { file } = await make();
  await assert.rejects(V.guardWrite({ file, session: null }, TREES, { method: "POST", body: "{\"tree\":[]}" }), e => e.code === "locked");
});

test("移行の計画と木（実行はしない）", async () => {
  const { file, session } = await make();
  const plan = V.planMigration([
    { path: "vault.json" }, { path: "README.md" }, { path: ".gitattributes" }, { path: ".github/workflows/x.yml" },
    { path: "raw/20261209-001.json" }, { path: "settings.json", isEnvelope: true }, { path: "documents/a/original.pdf" },
  ]);
  assert.deepEqual(plan.encrypt, ["raw/20261209-001.json", "documents/a/original.pdf"]);
  assert.deepEqual(plan.done, ["settings.json"]);
  assert.deepEqual(plan.keep, ["vault.json", "README.md", ".gitattributes", ".github/workflows/x.yml"]);
  const src = { "raw/20261209-001.json": synthRaw, "documents/a/original.pdf": new Uint8Array([7, 7]) };
  const tree = await V.buildMigrationTree({ file, session }, plan, async p => src[p]);
  assert.equal(tree.length, 3);
  assert.equal(await V.open(session, tree[0].path, tree[0].content), synthRaw);
  assert.deepEqual(await V.open(session, tree[1].path, tree[1].content), new Uint8Array([7, 7]));
  assert.equal(JSON.parse(tree[2].content).requireEncrypted, true);
});

// ---------- 新しいリポジトリへ暗号化して移す ----------
const { fakeGitHub } = require("./fake-github.js");
const callOf = gh => async (method, p, body) => {
  const out = gh.handle(method, "https://api.github.com/repos/o/new" + p, body ?? null, /^\/repos\/o\/new/);
  if (Array.isArray(out)) { const e = new Error(out[1].message); e.status = out[0]; throw e; }
  return JSON.parse(JSON.stringify(out));
};
const oldFiles = {
  "raw/20261209-001.json": synthRaw, "settings.json": "{\"items\":[]}", "Σ/Σ 1/manifest.json": "{\"title\":\"講演メモ\"}",
  "documents/d1/original.pdf": new Uint8Array([37, 80, 68, 70, 0, 255]), "README.md": "# library\n", ".gitignore": "/cache/\n",
};
const filesOf = o => Object.entries(o).map(([path, v]) => ({ path, read: async () => v }));

for (const [label, seed] of [["空のリポジトリ", null], ["README だけのリポジトリ", { "README.md": "# new\n" }]]) {
  test(`copyEncrypted: ${label}へ、暗号文だけを置く`, async () => {
    const gh = fakeGitHub(seed);
    const r = await V.copyEncrypted({ files: filesOf(oldFiles), call: callOf(gh), passphrase: PASS, iterations: FAST });
    const out = gh.files();
    assert.deepEqual([...out.keys()].sort(), [...Object.keys(oldFiles), "vault.json"].sort());
    const vf = JSON.parse(out.get("vault.json").toString());
    assert.equal(vf.requireEncrypted, true);
    const s = await V.unlock(vf, PASS);
    for (const [p, v] of Object.entries(oldFiles)) {
      const b = out.get(p);
      if (p === "README.md" || p === ".gitignore") { assert.equal(b.toString(), v); continue; }
      assert.ok(V.isEnvelopeText(b.toString()), p);
      assert.ok(!b.toString().includes("講演メモ") && !b.toString().includes("1765238400000"));
      const back = await V.open(s, p, b.toString());
      assert.deepEqual(typeof v === "string" ? back : [...back], typeof v === "string" ? v : [...v]);
    }
    assert.equal(await V.open(await V.unlock(vf, r.recoveryCode), "settings.json", out.get("settings.json").toString()), "{\"items\":[]}");
    assert.equal(gh.head().message, V.NEUTRAL_MESSAGE);
    assert.equal(r.encrypted, 4);
    // 履歴にも平文を残さない（空のリポジトリでは最初のコミットは vault.json だけ）
    assert.ok(gh.log.every(x => x.kind !== "blob"));
  });
}

test("copyEncrypted: 中身のあるリポジトリには移さない", async () => {
  const gh = fakeGitHub({ "raw/x.json": "{}" });
  await assert.rejects(V.copyEncrypted({ files: filesOf(oldFiles), call: callOf(gh), passphrase: PASS, iterations: FAST }), e => e.code === "target");
  assert.equal(gh.log.length, 0);
});

test("copyEncrypted: 大きなライブラリは木を何回かに分けて作る", async () => {
  const gh = fakeGitHub(null);
  const big = {}; for (let i = 0; i < 6; i++) big[`raw/2026120${i}-001.json`] = "x".repeat(1024 * 1024);
  await V.copyEncrypted({ files: filesOf(big), call: callOf(gh), passphrase: PASS, iterations: FAST });
  assert.ok(gh.log.filter(x => x.kind === "tree").length >= 2);
  assert.equal(gh.files().size, 7);
});

test("宣言の筆跡の書き出し（commands/*.json）だけは平文で書き、平文で読む", async () => {
  const { file, session } = await make();
  const strict = { file: { ...file, requireEncrypted: true }, session };
  const cmd = JSON.stringify({ format: "penarchive-commands", version: 1, raw: "raw/20261209-001.json", commands: [] });
  const out = JSON.parse((await V.guardWrite(strict, TREES, { method: "POST", body: JSON.stringify({ tree: [
    { path: "commands/20261209-001.json", mode: "100644", type: "blob", content: cmd },
    { path: "raw/20261209-001.json", mode: "100644", type: "blob", content: synthRaw },
  ] }) })).body);
  assert.equal(out.tree[0].content, cmd);
  assert.ok(V.isEnvelopeText(out.tree[1].content));
  assert.equal(await V.readText(strict, "commands/20261209-001.json", cmd), cmd);
  // 形の違う中身・別の場所は平文では通さない
  await assert.rejects(V.guardWrite(strict, TREES, { method: "POST", body: JSON.stringify({ tree: [{ path: "commands/x.json", mode: "100644", type: "blob", content: synthRaw }] }) }), e => e.code === "plaintext");
  const deep = JSON.parse((await V.guardWrite(strict, TREES, { method: "POST", body: JSON.stringify({ tree: [{ path: "commands/a/b.json", mode: "100644", type: "blob", content: cmd }] }) })).body);
  assert.ok(V.isEnvelopeText(deep.tree[0].content));
  await assert.rejects(V.readText(strict, "raw/x.json", cmd), e => e.code === "plaintext");
  assert.deepEqual(V.planMigration([{ path: "commands/20261209-001.json", isEnvelope: false }]).keep, ["commands/20261209-001.json"]);
});

test("corrections.json は平文で書き、平文で読む（形の違う中身は平文では通さない）", async () => {
  const { file, session } = await make();
  const strict = { file: { ...file, requireEncrypted: true }, session };
  const corr = JSON.stringify({ version: 1, items: [{ command: "1765238400000-0", read: "Σ3", memo: "メモ" }] });
  const out = JSON.parse((await V.guardWrite(strict, TREES, { method: "POST", body: JSON.stringify({ tree: [{ path: "corrections.json", mode: "100644", type: "blob", content: corr }] }) })).body);
  assert.equal(out.tree[0].content, corr);
  assert.equal(await V.readText(strict, "corrections.json", corr), corr);
  // 前に暗号文で置いたものも読める
  const env = await V.seal(session, "corrections.json", corr);
  assert.equal(await V.readText(strict, "corrections.json", env), corr);
  await assert.rejects(V.guardWrite(strict, TREES, { method: "POST", body: JSON.stringify({ tree: [{ path: "corrections.json", mode: "100644", type: "blob", content: synthRaw }] }) }), e => e.code === "plaintext");
  // 別の場所の corrections.json は今までどおり暗号化する
  const sub = JSON.parse((await V.guardWrite(strict, TREES, { method: "POST", body: JSON.stringify({ tree: [{ path: "x/corrections.json", mode: "100644", type: "blob", content: corr }] }) })).body);
  assert.ok(V.isEnvelopeText(sub.tree[0].content));
  assert.ok(V.planMigration([{ path: "corrections.json", isEnvelope: true }]).keep.includes("corrections.json"));
});
