// PenArchive: 宣言（ページ右上の記号と数字）の筆跡を画像にして、Gemini API に読ませる（試験的）。
//
// - 送るのは宣言の筆跡だけを描いた PNG と、読み方の説明（記号の一覧・直前の宣言）だけ。リポジトリ名・本文・トークンは送らない。
// - 結果は候補として見せるだけ。採用したときだけ、ふつうの訂正（corrections.json の command + read）になる。
//   編成は今までどおり入力から決まる（LLM の答えは編成に直接は入らない）。
// - キーはこのブラウザの localStorage にだけ置く（pa.llm.key）。
// ブラウザ（<script src>）でも Node（require）でも動く。画像を作る render だけ DOM の canvas を使う。
(function (root) {
"use strict";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/";
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const SYMBOLS = ["Γ", "Δ", "Θ", "Λ", "Ξ", "Π", "Σ", "Υ", "Φ", "Ψ", "Ω"];
const READ_RE = /^([ΓΔΘΛΞΠΣΥΦΨΩ])?\d{1,4}$/;
const isRead = v => v === "check" || v === "none" || READ_RE.test(v);

/** 書き手の向きの点列（[[{x,y}…]…]）を、余白つきで決まった大きさに収める線の配列にする */
function layout(strokes, width = 512, height = 256, pad = 28) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of strokes) for (const p of s) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
  if (!(minX <= maxX)) return [];
  const w = Math.max(maxX - minX, 1e-6), h = Math.max(maxY - minY, 1e-6);
  const k = Math.min((width - 2 * pad) / w, (height - 2 * pad) / h);
  const ox = (width - w * k) / 2, oy = (height - h * k) / 2;
  return strokes.map(s => s.map(p => [ox + (p.x - minX) * k, oy + (p.y - minY) * k]));
}

/** 白地に黒の線で PNG を作り、base64（data: を除いた部分）を返す。ブラウザだけ */
function renderPNG(strokes, width = 512, height = 256) {
  const c = document.createElement("canvas");
  c.width = width; c.height = height;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, width, height);
  g.strokeStyle = "#000"; g.fillStyle = "#000"; g.lineWidth = 5; g.lineCap = "round"; g.lineJoin = "round";
  for (const s of layout(strokes, width, height)) {
    if (s.length === 1) { g.beginPath(); g.arc(s[0][0], s[0][1], 2.5, 0, 2 * Math.PI); g.fill(); continue; }
    g.beginPath(); g.moveTo(s[0][0], s[0][1]);
    for (let i = 1; i < s.length; i++) g.lineTo(s[i][0], s[i][1]);
    g.stroke();
  }
  return c.toDataURL("image/png").split(",")[1];
}

/** 読み方の説明。previous は時刻で直前の宣言の読み（なければ null） */
function buildPrompt({ previous = null } = {}) {
  const lines = [
    "This image shows a handwritten page declaration from the top-right corner of a notebook page, drawn with a digital pen.",
    "Read it and answer with JSON only.",
    "",
    "A valid declaration is one of:",
    `- An optional single Greek capital letter from this list: ${SYMBOLS.join(" ")}, followed by 1 to 4 digits. Examples: "Δ6", "Σ01", "Π02", "12", "3". Keep leading zeros exactly as written ("01" stays "01").`,
    '- A check mark, written as a large "×" or as a loop like the Greek letter "α". Answer "check".',
    "",
    "Notes:",
    "- The letter, if any, comes first (leftmost) and is about the same size as the digits or larger. Δ is a closed triangle; Λ has no bottom stroke. Π has a top bar and two legs; its bar may extend over the next digit.",
    "- Parts crossed out with horizontal lines, or scribbled over to blacken them, were cancelled by the writer: ignore them and read only what remains.",
    "- A tiny dot or speck is noise, not a character.",
    '- If nothing valid remains, answer "none".',
  ];
  if (previous) lines.push("", `The previous declaration, written earlier, was "${previous}". Page numbers usually go up by one. Use this only to break a tie between readings that look equally plausible; never let it override what is clearly written.`);
  lines.push("", 'Answer format: {"read": "<declaration, check, or none>", "confidence": <0 to 1>, "note": "<short reason, in Japanese>"}');
  return lines.join("\n");
}

const SCHEMA = {
  type: "OBJECT",
  properties: { read: { type: "STRING" }, confidence: { type: "NUMBER" }, note: { type: "STRING" } },
  required: ["read", "confidence"],
};

function requestBody(png, prompt) {
  return {
    contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: "image/png", data: png } }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA },
  };
}

/** API の答えから {read, confidence, note} を取り出す。形が違えば例外 */
function parseResponse(json) {
  const text = (json?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim();
  if (!text) {
    const why = json?.promptFeedback?.blockReason || json?.candidates?.[0]?.finishReason || "空の答え";
    throw new Error(`答えがありません（${why}）`);
  }
  let o;
  try { o = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { throw new Error("答えを JSON として読めません: " + text.slice(0, 80)); }
  const read = String(o.read ?? "").normalize("NFC").replace(/\s+/g, "");
  if (!isRead(read)) throw new Error(`宣言の形ではない答え: ${read || "（空）"}`);
  const c = Number(o.confidence);
  return { read, confidence: Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : null, note: typeof o.note === "string" ? o.note : "" };
}

/** 1 件を聞く。失敗は例外（status つき。429 は枠の使い切り） */
async function ask({ key, model = DEFAULT_MODEL, png, prompt, fetchImpl = (typeof fetch !== "undefined" ? fetch : null) }) {
  if (!key) throw new Error("API キーがありません");
  const r = await fetchImpl(ENDPOINT + encodeURIComponent(model) + ":generateContent", {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(requestBody(png, prompt)),
    referrerPolicy: "no-referrer",
  });
  let json = null;
  try { json = await r.json(); } catch {}
  if (!r.ok) {
    const e = new Error(r.status === 429 ? "無料枠の上限に達しました（しばらく待つか、明日また試してください）"
      : `Gemini API のエラー ${r.status}${json?.error?.message ? ": " + json.error.message : ""}`);
    e.status = r.status;
    throw e;
  }
  return parseResponse(json);
}

const api = { DEFAULT_MODEL, ENDPOINT, layout, renderPNG, buildPrompt, requestBody, parseResponse, ask, isRead };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenLLM = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
