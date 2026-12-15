// PenArchive: 宣言（ページ右上の記号と数字）の筆跡を、番号つきの表にした 1 枚の画像にまとめて Gemini API に読ませる（試験的）。
//
// 表の書式（誤読を減らすための決まり）:
// - 宣言は書いた順に、左から右・上から下へ並べる。前後の宣言が同じ画像に入るので、番号の続き具合や同じ記号の書き癖も手がかりになる。
// - 各マスの上に、灰色の帯に白抜きの活字で「No.k」を付ける。手書きの黒い線と見た目をはっきり分け、マスの中には何も書き足さない。
// - マスの枠は薄い灰色の細い線にする（黒い線だと取り消し線や字の一部と取り違えやすい）。
// - 1 枚の中では全マス同じ縮尺で描く（マスごとに拡大すると、小さな点や汚れが字に見えてしまう）。
// - 1 枚は 4 列 × 4 行の 16 マスまで。答えは番号つきの JSON で返させ、番号で照らし合わせる（抜け・重複は誤りとして扱う）。
//
// - 送るのは宣言の筆跡だけを描いた PNG と、読み方の説明（記号の一覧・表の直前の宣言の読み）だけ。リポジトリ名・本文・トークンは送らない。
// - 結果は候補として見せるだけ。採用したときだけ、ふつうの訂正（corrections.json の command + read）になる。
// - キーはこのブラウザの localStorage にだけ置く（pa.llm.key）。
// ブラウザ（<script src>）でも Node（require）でも動く。画像を作る renderSheet だけ DOM の canvas を使う。
(function (root) {
"use strict";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/";
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const SYMBOLS = ["Γ", "Δ", "Θ", "Λ", "Ξ", "Π", "Σ", "Υ", "Φ", "Ψ", "Ω"];
const READ_RE = /^([ΓΔΘΛΞΠΣΥΦΨΩ])?\d{1,4}$/;
const isRead = v => v === "check" || v === "none" || READ_RE.test(v);

// 表の形。1 マス 256×128（筆跡の部分）＋番号の帯 24。4 列 × 4 行で 1024×608
// unit: 紙のセル（2.37 mm）1 つを何 px で描くか。宣言の欄（16×10 セル）がマスにほぼ収まる大きさ。はみ出すときだけ表全体を縮める
const SHEET = { cols: 4, cellW: 256, cellH: 128, labelH: 24, pad: 12, maxCells: 16, unit: 14, lineWidth: 4 };

function boxOf(strokes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of strokes) for (const p of s) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
  return minX <= maxX ? { minX, minY, w: maxX - minX, h: maxY - minY } : null;
}

/** 表全体で使う縮尺（紙のセル 1 つあたりの px）。どのマスもはみ出さない範囲で unit まで */
function sheetScale(cells, o = SHEET) {
  let k = o.unit;
  for (const s of cells) {
    const b = boxOf(s);
    if (!b) continue;
    if (b.w > 0) k = Math.min(k, (o.cellW - 2 * o.pad) / b.w);
    if (b.h > 0) k = Math.min(k, (o.cellH - 2 * o.pad) / b.h);
  }
  return k;
}

/** 1 マスの線を、縮尺 k で中央に置いた座標（マスの左上が原点）にする */
function placeCell(strokes, k, o = SHEET) {
  const b = boxOf(strokes);
  if (!b) return [];
  const ox = (o.cellW - b.w * k) / 2, oy = (o.cellH - b.h * k) / 2;
  return strokes.map(s => s.map(p => [ox + (p.x - b.minX) * k, oy + (p.y - b.minY) * k]));
}

/** 宣言の数から表の大きさ（列・行・画像の幅と高さ） */
function sheetSize(n, o = SHEET) {
  const cols = Math.min(o.cols, Math.max(1, n)), rows = Math.max(1, Math.ceil(n / cols));
  return { cols, rows, width: cols * o.cellW, height: rows * (o.cellH + o.labelH) };
}

/** 宣言の筆跡の配列（各要素は書き手の向きの点列 [[{x,y}…]…]）を、番号つきの表にした PNG（base64）にする。ブラウザだけ */
function renderSheet(cells, o = SHEET) {
  const { cols, width, height } = sheetSize(cells.length, o);
  const k = sheetScale(cells, o);
  const c = document.createElement("canvas");
  c.width = width; c.height = height;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, width, height);
  cells.forEach((strokes, i) => {
    const x0 = (i % cols) * o.cellW, y0 = Math.floor(i / cols) * (o.cellH + o.labelH);
    g.fillStyle = "#6b6b6b"; g.fillRect(x0, y0, o.cellW, o.labelH);
    g.fillStyle = "#fff"; g.font = "bold 16px Helvetica, Arial, sans-serif"; g.textBaseline = "middle";
    g.fillText(`No.${i + 1}`, x0 + 8, y0 + o.labelH / 2 + 1);
    g.strokeStyle = "#c8c8c8"; g.lineWidth = 1; g.strokeRect(x0 + 0.5, y0 + 0.5, o.cellW - 1, o.cellH + o.labelH - 1);
    g.strokeStyle = "#000"; g.fillStyle = "#000"; g.lineWidth = o.lineWidth; g.lineCap = "round"; g.lineJoin = "round";
    const top = y0 + o.labelH;
    for (const s of placeCell(strokes, k, o)) {
      if (s.length === 1) { g.beginPath(); g.arc(x0 + s[0][0], top + s[0][1], o.lineWidth / 2, 0, 2 * Math.PI); g.fill(); continue; }
      g.beginPath(); g.moveTo(x0 + s[0][0], top + s[0][1]);
      for (let j = 1; j < s.length; j++) g.lineTo(x0 + s[j][0], top + s[j][1]);
      g.stroke();
    }
  });
  return c.toDataURL("image/png").split(",")[1];
}

/** 読み方の説明。count はマスの数、previous は No.1 の直前の宣言の読み（なければ null） */
function buildPrompt({ count, previous = null }) {
  const lines = [
    `This image is a table of ${count} handwritten page declarations, each taken from the top-right corner of a notebook page and drawn with a digital pen.`,
    `Each cell has a gray header with a printed label "No.1" to "No.${count}". The label is not part of the handwriting; read only the black handwritten strokes below it. Cells are numbered left to right, then top to bottom, and were written in this order over time. All cells use the same scale, so relative sizes are meaningful.`,
    "Read every cell and answer with JSON only.",
    "",
    "A valid declaration is one of:",
    `- An optional single Greek capital letter from this list: ${SYMBOLS.join(" ")}, followed by 1 to 4 digits. Examples: "Δ6", "Σ01", "Π02", "12", "3". Keep leading zeros exactly as written ("01" stays "01").`,
    '- A check mark, written as a large "×" or as a loop like the Greek letter "α". Answer "check".',
    "",
    "How they are used (helps when a cell is ambiguous):",
    '- "X01" (a letter and 01) starts or resumes the notebook X. Later cells then usually continue with X2, X3, ... (or just 2, 3, ...), going up by one, one per page.',
    "- A check mark closes the current notebook.",
    "- The same writer drew every cell, so the same letter looks alike across cells. Compare cells with each other.",
    "",
    "Notes on shapes:",
    "- The letter, if any, comes first (leftmost) and is about the same size as the digits or larger. Δ is a closed triangle; Λ has no bottom stroke. Π has a top bar and two legs; its bar may extend over the next digit.",
    "- Parts crossed out with horizontal lines, or scribbled over to blacken them, were cancelled by the writer: ignore them and read only what remains.",
    "- A tiny dot or speck is noise, not a character.",
    '- If nothing valid remains in a cell, answer "none" for it.',
    "- Read what is written. Use the sequence only to choose between readings that look equally plausible; never let it override what is clearly written.",
  ];
  if (previous) lines.push("", `The declaration written just before No.1 was "${previous}".`);
  lines.push("", `Answer format: {"items": [{"no": 1, "read": "<declaration, check, or none>", "confidence": <0 to 1>, "note": "<short reason, in Japanese>"}, ...]} with exactly one item for each of No.1 to No.${count}.`);
  return lines.join("\n");
}

const SCHEMA = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { no: { type: "INTEGER" }, read: { type: "STRING" }, confidence: { type: "NUMBER" }, note: { type: "STRING" } },
        required: ["no", "read", "confidence"],
      },
    },
  },
  required: ["items"],
};

function requestBody(png, prompt) {
  return {
    contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: "image/png", data: png } }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA },
  };
}

/** API の答えから、マスごとの {read, confidence, note} か {error} の配列（長さ count、No.1 が先頭）を取り出す。全体が読めなければ例外 */
function parseResponse(json, count) {
  const text = (json?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim();
  if (!text) {
    const why = json?.promptFeedback?.blockReason || json?.candidates?.[0]?.finishReason || "空の答え";
    throw new Error(`答えがありません（${why}）`);
  }
  let o;
  try { o = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { throw new Error("答えを JSON として読めません: " + text.slice(0, 80)); }
  const list = Array.isArray(o) ? o : o?.items;
  if (!Array.isArray(list)) throw new Error("答えに items がありません");
  const out = Array.from({ length: count }, () => ({ error: "答えにこの番号がありません" }));
  const seen = new Set();
  for (const it of list) {
    const no = Number(it?.no);
    if (!Number.isInteger(no) || no < 1 || no > count) continue;
    if (seen.has(no)) { out[no - 1] = { error: "同じ番号の答えが 2 つあります" }; continue; }
    seen.add(no);
    const read = String(it.read ?? "").normalize("NFC").replace(/\s+/g, "");
    if (!isRead(read)) { out[no - 1] = { error: `宣言の形ではない答え: ${read || "（空）"}` }; continue; }
    const c = Number(it.confidence);
    out[no - 1] = { read, confidence: Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : null, note: typeof it.note === "string" ? it.note : "" };
  }
  return out;
}

/** 1 枚の表を聞く。失敗は例外（status つき。429 は枠の使い切り） */
async function ask({ key, model = DEFAULT_MODEL, png, count, previous = null, fetchImpl = (typeof fetch !== "undefined" ? fetch : null) }) {
  if (!key) throw new Error("API キーがありません");
  const r = await fetchImpl(ENDPOINT + encodeURIComponent(model) + ":generateContent", {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(requestBody(png, buildPrompt({ count, previous }))),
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
  return parseResponse(json, count);
}

/** n 件の宣言（時刻順）を、1 枚 max 件までの、なるべく同じ件数の表に分ける。各表は [始まりの添字, 終わりの添字) */
function chunks(n, max = SHEET.maxCells) {
  const k = Math.ceil(n / max), out = [];
  for (let i = 0; i < k; i++) out.push([Math.round(i * n / k), Math.round((i + 1) * n / k)]);
  return out;
}

/** 添字 i の宣言を含む表の範囲。前を多めに（前の宣言のほうが手がかりになる）、全体で max 件まで */
function windowAround(i, n, max = SHEET.maxCells, after = 3) {
  const end = Math.min(n, i + 1 + after);
  const start = Math.max(0, end - max);
  return [start, Math.min(n, start + max)];
}

const api = { DEFAULT_MODEL, ENDPOINT, SHEET, sheetScale, placeCell, sheetSize, renderSheet, buildPrompt, requestBody, parseResponse, ask, chunks, windowAround, isRead };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenLLM = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
