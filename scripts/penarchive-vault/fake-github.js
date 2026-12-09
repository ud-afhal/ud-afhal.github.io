// 試験用の偽の GitHub（git data API と Contents API の必要な分だけ。メモリの中）
"use strict";
const crypto = require("node:crypto");

// ---------- 偽の GitHub（git data API の必要な分だけ） ----------
function fakeGitHub(seed) {
  const blobs = new Map(), trees = new Map(), commits = new Map();
  const log = [];   // 書き込みの記録 { kind, body }
  const blobOf = buf => { const sha = crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex"); blobs.set(sha, buf); return sha; };
  const treeOf = map => { const sha = crypto.createHash("sha1").update(JSON.stringify([...map].sort())).digest("hex"); trees.set(sha, new Map(map)); return sha; };
  const commitOf = (tree, parents, message) => { const sha = crypto.createHash("sha1").update(tree + parents.join() + message + Math.random()).digest("hex"); commits.set(sha, { tree, parents, message }); return sha; };
  // seed が null なら空のリポジトリ（Git Data API は 409。Contents API で最初のファイルを置ける）
  let head = seed ? commitOf(treeOf(new Map(Object.entries(seed).map(([p, t]) => [p, blobOf(Buffer.from(t))]))), [], "seed") : null;
  function handle(method, url, body, prefix = /^\/repos\/o\/r/) {
    const u = new URL(url), p = u.pathname.replace(prefix, "");
    let m;
    if (method === "GET" && p === "") return { private: true, permissions: { push: true } };
    if (method === "PUT" && (m = p.match(/^\/contents\/(.+)$/))) {
      log.push({ kind: "contents", body });
      const map = new Map(head ? trees.get(commits.get(head).tree) : []);
      map.set(decodeURIComponent(m[1]), blobOf(Buffer.from(body.content, "base64")));
      const tree = treeOf(map); head = commitOf(tree, head ? [head] : [], body.message);
      return { commit: { sha: head, tree: { sha: tree } } };
    }
    if (!head && p.startsWith("/git/")) return [409, { message: "Git Repository is empty." }];
    if (method === "GET" && p === "/git/ref/heads/main") return { object: { sha: head } };
    if (method === "GET" && (m = p.match(/^\/git\/commits\/(\w+)$/))) { const c = commits.get(m[1]); return { sha: m[1], tree: { sha: c.tree }, message: c.message, committer: { date: new Date().toISOString() } }; }
    if (method === "GET" && (m = p.match(/^\/git\/trees\/(\w+)$/))) return { tree: [...trees.get(m[1])].map(([path, sha]) => ({ path, sha, type: "blob", mode: "100644" })), truncated: false };
    if (method === "GET" && (m = p.match(/^\/git\/blobs\/(\w+)$/))) return { sha: m[1], content: blobs.get(m[1]).toString("base64"), encoding: "base64" };
    if (method === "POST" && p === "/git/blobs") { log.push({ kind: "blob", body }); return { sha: blobOf(body.encoding === "base64" ? Buffer.from(body.content, "base64") : Buffer.from(body.content)) }; }
    if (method === "POST" && p === "/git/trees") {
      log.push({ kind: "tree", body });
      const map = new Map(body.base_tree ? trees.get(body.base_tree) : []);
      for (const e of body.tree) { if (e.sha === null) map.delete(e.path); else if (e.sha) map.set(e.path, e.sha); else map.set(e.path, blobOf(Buffer.from(e.content))); }
      return { sha: treeOf(map) };
    }
    if (method === "POST" && p === "/git/commits") { log.push({ kind: "commit", body }); return { sha: commitOf(body.tree, body.parents, body.message) }; }
    if (method === "PATCH" && p === "/git/refs/heads/main") { if (commits.get(body.sha).parents[0] !== head) return [422, { message: "not fast forward" }]; head = body.sha; return { ref: "refs/heads/main" }; }
    return [404, { message: "not found " + method + " " + p }];
  }
  const files = () => { if (!head) return new Map(); const t = trees.get(commits.get(head).tree); return new Map([...t].map(([p, s]) => [p, blobs.get(s)])); };
  return { handle, log, files, head: () => commits.get(head) };
}

// 複数のリポジトリ（{ "o/r": seed, "o/new": null }）を 1 つの偽の GitHub にまとめる
function fakeHub(repos) {
  const hub = Object.fromEntries(Object.entries(repos).map(([n, seed]) => [n, fakeGitHub(seed)]));
  const handle = (method, url, body) => {
    const m = new URL(url).pathname.match(/^\/repos\/([^/]+\/[^/]+)/);
    const g = m && hub[m[1]];
    if (!g) return [404, { message: "Not Found" }];
    return g.handle(method, url, body, new RegExp("^/repos/" + m[1].replace(/[.]/g, "\\.")));
  };
  return { hub, handle };
}
module.exports = { fakeGitHub, fakeHub };
