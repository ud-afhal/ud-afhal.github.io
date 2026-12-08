// 一時的: 保存済みの GitHub トークンを表示・コピーする（ブラウザーの移行用）。
// 移行が済んだら，このファイルと，これを読み込む <script src="token-reveal.js"> の行
// （editor.html・materials.html・penarchive.html）と，penarchive.html のメニューの
// data-token-reveal-key のボタンを消せば元に戻る。
// トークンの入力欄そのもの（type="password"・autocomplete="new-password" など）には手を触れない。
"use strict";
(() => {
  // 入力欄の id → localStorage のキー
  const FIELDS = {
    githubToken: "hp.drafts.token", // editor.html
    siteToken: "hp.site.token",     // materials.html（公開）
    draftsToken: "hp.drafts.token", // materials.html（下書き）
    tokIn: "pa.token",              // penarchive.html
  };

  const read = key => { try { return localStorage.getItem(key) || ""; } catch { return ""; } };
  let box = null;

  function close() { if (box) { box.remove(); box = null; } }

  async function copy(text, btn) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const sel = getSelection(), r = document.createRange();
      r.selectNodeContents(box.querySelector("code")); sel.removeAllRanges(); sel.addRange(r);
      document.execCommand("copy");
    }
    btn.textContent = "コピーしました";
    setTimeout(() => { if (btn.isConnected) btn.textContent = "コピー"; }, 1500);
  }

  function show(key) {
    close();
    const token = read(key);
    box = document.createElement("div");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "保存済みトークン");
    box.style.cssText = "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:10000;"
      + "max-width:min(92vw,640px);background:#fff;color:#111;border:1px solid #888;border-radius:2px;"
      + "padding:10px 12px;box-shadow:0 2px 10px rgba(0,0,0,.2);font-size:14px;";
    const label = document.createElement("div");
    label.textContent = key + (token ? "" : "（保存されていません）");
    label.style.cssText = "font-size:12px;color:#666;margin-bottom:6px;";
    const code = document.createElement("code");
    code.textContent = token;
    code.style.cssText = "display:block;font-family:ui-monospace,monospace;word-break:break-all;user-select:all;margin-bottom:8px;";
    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;gap:8px;justify-content:flex-end;";
    const mk = (text, fn) => { const b = document.createElement("button"); b.type = "button"; b.textContent = text; b.onclick = fn; bar.append(b); return b; };
    if (token) { const c = mk("コピー", () => copy(token, c)); }
    mk("閉じる", close);
    box.append(label, code, bar);
    document.body.append(box);
  }

  // 入力欄の隣に「保存済みを表示」ボタンを置く
  function install() {
    for (const [id, key] of Object.entries(FIELDS)) {
      const input = document.getElementById(id);
      if (!input || document.querySelector(`[data-token-reveal-for="${id}"]`)) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = "保存済みを表示";
      b.dataset.tokenRevealKey = key;
      b.dataset.tokenRevealFor = id;
      // editor.html は「保存」「トークンを消す」の並びに，ほかは入力欄のすぐ下に
      const actions = input.closest("#githubPanel")?.querySelector(".workspace-actions");
      if (actions) { b.className = "editor-button"; actions.append(b); }
      else { b.style.marginTop = "4px"; input.after(b); }
    }
  }

  // data-token-reveal-key をもつボタン（動的に作られるメニューも含む）を押したら表示
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-token-reveal-key]");
    if (!b) return;
    e.preventDefault();
    show(b.dataset.tokenRevealKey);
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape") close(); });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install);
  else install();
})();
