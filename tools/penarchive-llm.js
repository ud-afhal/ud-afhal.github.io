// PenArchive: 宣言（ページ右上の記号と数字）の筆跡を、番号つきの表にした 1 枚の画像にまとめて Gemini API に読ませる（試験的）。
//
// 表の書式（誤読を減らすための決まり）:
// - 宣言は書いた順に、左から右・上から下へ並べる。前後の宣言が同じ画像に入るので、番号の続き具合や同じ記号の書き癖も手がかりになる。
// - 各マスの上に、灰色の帯に白抜きの活字で「No.k」を付ける。手書きの黒い線と見た目をはっきり分け、マスの中には何も書き足さない。
// - マスの枠は薄い灰色の細い線にする（黒い線だと取り消し線や字の一部と取り違えやすい）。
// - 1 枚の中では全マス同じ縮尺で描く（マスごとに拡大すると、小さな点や汚れが字に見えてしまう）。
// - 1 枚は 64 マスまで（設定で変えられる）。件数が少ないほどマスを大きく描く。答えは番号をキーにした短い JSON（{"1":"Δ7","2":"Σ01?"}）で返させ、番号で照らし合わせる。
//   自信がない読みにだけ末尾に "?" を付けさせる（理由や確信度の数値は出させない。出力のトークンを節約する）。
// - 書き直しの見分け: 1 つの宣言の画を、5 秒以上の間を区切りに「回」に分け、最後の回を黒、それより前の回を薄い灰色で描く。
//   灰色の回が取り消し線や塗りつぶしで消されていれば捨てた書き直し。消されずに別の宣言として読めるなら、
//   上書きではなく別のページに書いた宣言とみなす（人は上書きするとき取り消し線を引くため）。答えは "前の回>最後の回"（"Σ5>Δ01"）。
//
// - 送るのは宣言の筆跡だけを描いた PNG と、読み方の説明（記号の一覧・表の直前の宣言の読み）だけ。リポジトリ名・本文・トークンは送らない。
// - 結果は候補として見せるだけ。採用したときだけ、ふつうの訂正（corrections.json の command + read）になる。
// - キーはこのブラウザの localStorage にだけ置く（pa.llm.key）。
// ブラウザ（<script src>）でも Node（require）でも動く。画像を作る renderSheet だけ DOM の canvas を使う。
(function (root) {
"use strict";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/";
const DEFAULT_MODEL = "gemini-3.8-flash";
// 画像の解像度（Gemini 3 以降の media_resolution）は high（画像 1 枚 1,120 トークン）に固定する。
// 何画素に縮めて読むかは公開されていない。"" は指定しない（モデルの既定）
const DEFAULT_RESOLUTION = "high";
// 記号は penarchive-engine.js の GREEK・LATIN と同じ（試験で確かめる）。O・I は 0・1 と見分けられないので使わない。Υ は Y にまとめる
const GREEK = ["Γ", "Δ", "Θ", "Λ", "Ξ", "Π", "Σ", "Φ", "Ψ", "Ω"];
const LATIN = [..."ABCDEFGHJKLMNPQRSTUVWXYZ"];
const SYMBOLS = [...GREEK, ...LATIN];
const READ_RE = new RegExp(`^[${SYMBOLS.join("")}]?\\d{1,4}$`);
const isRead = v => v === "check" || v === "none" || READ_RE.test(v);
// 1 つの宣言の画を「回」に分ける間（ms）。これ以上あいたら、別の回（書き直しか、別のページの宣言）として描き分ける
const SESSION_GAP_MS = 5000;
/** 画の時刻 [{start, end}…]（書いた順）から、最後の回より前の画なら true の配列 */
function earlierFlags(times) {
  let s = 0;
  for (let i = 1; i < times.length; i++) if (times[i].start - times[i - 1].end >= SESSION_GAP_MS) s = i;
  return times.map((_, i) => i < s);
}

// 表の形。件数が少ないほどマスを大きく描く（16 件まで 256×128・32 件まで 192×96・42 件まで 160×80・64 件まで 128×64）。
// unit: 紙のセル（2.37 mm）1 つを何 px で描くか。宣言の欄（16×10 セル）がマスにほぼ収まる大きさ。はみ出すときだけ表全体を縮める
// maxCells: 1 枚に入れる宣言の数の上限の既定（設定で変えられる）
const SHEET = { cols: 4, cellW: 256, cellH: 128, labelH: 24, pad: 12, maxCells: 64, unit: 14, lineWidth: 4, font: 16 };
const LAYOUTS = [[16, 4, 256], [32, 4, 192], [42, 6, 160], [64, 8, 128]];
/** n 件を 1 枚に描くときの形（マスの大きさに合わせて、番号の帯・線の太さ・字の大きさも縮める） */
function layoutFor(n) {
  const [, cols, w] = LAYOUTS.find(l => n <= l[0]) || LAYOUTS[LAYOUTS.length - 1];
  const k = w / 256;
  return { ...SHEET, cols, cellW: w, cellH: w / 2, labelH: Math.round(24 * Math.max(k, 0.67)), pad: Math.round(12 * k), unit: 14 * k,
    lineWidth: Math.max(2.5, 4 * k), font: Math.round(16 * Math.max(k, 0.75)) };
}

function boxOf(strokes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of strokes) for (const p of s) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
  return minX <= maxX ? { minX, minY, w: maxX - minX, h: maxY - minY } : null;
}

/** 表全体で使う縮尺（紙のセル 1 つあたりの px）。どのマスもはみ出さない範囲で unit まで */
function sheetScale(cells, o = layoutFor(cells.length)) {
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
  return strokes.map(s => { const o = s.map(p => [ox + (p.x - b.minX) * k, oy + (p.y - b.minY) * k]); if (s.gray) o.gray = true; return o; });
}

// 前の回の画の色。黒い線と見分けがつき、縮めても消えない濃さ
const GRAY = "#b4b4b4";

/** 宣言の数から表の大きさ（列・行・画像の幅と高さ） */
function sheetSize(n, o = layoutFor(n)) {
  const cols = Math.min(o.cols, Math.max(1, n)), rows = Math.max(1, Math.ceil(n / cols));
  return { cols, rows, width: cols * o.cellW, height: rows * (o.cellH + o.labelH) };
}

/** 宣言の筆跡の配列（各要素は書き手の向きの点列 [[{x,y}…]…]）を、番号つきの表にした PNG（base64）にする。ブラウザだけ。
 *  点列に gray: true が付いた画（前の回）は薄い灰色で描く */
function renderSheet(cells, o = layoutFor(cells.length)) {
  const { cols, width, height } = sheetSize(cells.length, o);
  const k = sheetScale(cells, o);
  const c = document.createElement("canvas");
  c.width = width; c.height = height;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, width, height);
  cells.forEach((strokes, i) => {
    const x0 = (i % cols) * o.cellW, y0 = Math.floor(i / cols) * (o.cellH + o.labelH);
    g.fillStyle = "#6b6b6b"; g.fillRect(x0, y0, o.cellW, o.labelH);
    g.fillStyle = "#fff"; g.font = `bold ${o.font}px Helvetica, Arial, sans-serif`; g.textBaseline = "middle";
    g.fillText(`No.${i + 1}`, x0 + Math.max(5, o.pad * 0.7), y0 + o.labelH / 2 + 1);
    g.strokeStyle = "#c8c8c8"; g.lineWidth = 1; g.strokeRect(x0 + 0.5, y0 + 0.5, o.cellW - 1, o.cellH + o.labelH - 1);
    g.lineWidth = o.lineWidth; g.lineCap = "round"; g.lineJoin = "round";
    const top = y0 + o.labelH;
    for (const s of placeCell(strokes, k, o)) {
      g.strokeStyle = g.fillStyle = s.gray ? GRAY : "#000";
      if (s.length === 1) { g.beginPath(); g.arc(x0 + s[0][0], top + s[0][1], o.lineWidth / 2, 0, 2 * Math.PI); g.fill(); continue; }
      g.beginPath(); g.moveTo(x0 + s[0][0], top + s[0][1]);
      for (let j = 1; j < s.length; j++) g.lineTo(x0 + s[j][0], top + s[j][1]);
      g.stroke();
    }
  });
  return c.toDataURL("image/png").split(",")[1];
}

/** 読み方の説明。count はマスの数、previous は No.1 の直前の宣言の読み（なければ null）。
 *  turns: 向きを確かめる表（同じ宣言を 3 通りに回した組を並べたもの）のとき、1 組のマスの数（3） */
function buildPrompt({ count, previous = null, turns = 0, gray = false }) {
  if (turns) return buildTurnsPrompt(count, turns);
  const lines = [
    `This image is a table of ${count} handwritten page declarations, each taken from the top-right corner of a notebook page and drawn with a digital pen.`,
    `Each cell has a gray header with a printed label "No.1" to "No.${count}". The label is not part of the handwriting; read only the ${gray ? "handwritten strokes (black, and light gray in some cells)" : "black handwritten strokes"} below it. Cells are numbered left to right, then top to bottom, and were written in this order over time. All cells use the same scale, so relative sizes are meaningful.`,
    "Read every cell and answer with JSON only.",
    "",
    "A valid declaration is one of:",
    `- An optional single capital letter, ${GREEK.join(" ")} (Greek capitals) or ${LATIN.join(" ")} (Latin capitals), followed by 1 to 4 digits. Examples: "Δ6", "Σ01", "A02", "12", "3". Keep leading zeros exactly as written ("01" stays "01").`,
    '- A check mark, written as a large "×" or as a loop like the Greek letter "α". Answer "check".',
    "",
    "How they are used (helps when a cell is ambiguous):",
    '- A letter and 01 (e.g. "Σ01") starts a new notebook of that letter. Later cells then usually continue with Σ2, Σ3, ... (or just 2, 3, ...), going up by one, one per page.',
    "- A check mark closes the current notebook.",
    "- The same writer drew every cell, so the same letter looks alike across cells. Compare cells with each other.",
    "",
    "Notes on shapes:",
    "- The letter, if any, comes first (leftmost) and is about the same size as the digits or larger. Δ is a closed triangle; Λ has no bottom stroke. Π has a top bar and two legs; its bar may extend over the next digit.",
    "- The letters O and I are never used: a circle is the digit 0 and a single vertical stroke is the digit 1. A Y shape is always the Latin letter Y, never Greek Upsilon. E may be written in rounded strokes like \"ε\"; answer \"E\".",
    "- Some letters resemble digits or other letters: D and 0, Z and 2, S and 5, G and 6, T and 7, B and 8, A and Λ, D and Δ. When the shape alone does not settle it, use the neighbouring cells, and add \"?\" if it is still unclear.",
    '- "×" with digits after it is the letter X (e.g. "X3"); "×" alone is a check mark.',
    "- Parts crossed out with horizontal lines, or scribbled over to blacken them, were cancelled by the writer: ignore them and read only what remains.",
    "- A tiny dot or speck is noise, not a character.",
    '- If nothing valid remains in a cell, answer "none" for it.',
    '- If the handwriting in a cell is clearly turned (upside down or sideways) so that you cannot read it upright, answer "!" for it. It will be sent again turned the other ways.',
    "- Read what is written. Use the sequence only to choose between readings that look equally plausible; never let it override what is clearly written.",
  ];
  if (gray) lines.push("",
    "Gray strokes: some cells contain light gray strokes as well as black ones. Gray strokes were written earlier; the black strokes were written last, at least 5 seconds later.",
    "- Read the black strokes as the cell's declaration. The black strokes may also cross out or scribble over gray ones.",
    '- If the gray strokes were crossed out or scribbled over (by gray or black strokes), they were cancelled: answer "x>" followed by the reading of the black strokes, e.g. "x>Δ01".',
    '- If the gray strokes, not cancelled, form a different valid declaration of their own, answer both, gray first: "Σ5>Δ01". The writer never overwrites without crossing out, so such a cell holds two separate declarations.',
    "- If the gray and black strokes together form one declaration (black retraces the gray, or completes it, e.g. a letter first and its digits later), read them together and answer just that one reading, without \">\".",
    '- If the gray strokes are not a declaration (a dot, a stray mark), answer just the reading of the black strokes.');
  if (previous) lines.push("", `The declaration written just before No.1 was "${previous}".`);
  lines.push("", `Answer format: one JSON object whose keys are the cell numbers "1" to "${count}" and whose values are the readings, e.g. {"1": "Δ7", "2": "check", "3": "Σ01?"${gray ? ', "4": "Σ5>Δ01"' : ""}}. Add "?" at the end of a reading only when you are not sure of it. No other text.`);
  return lines.join("\n");
}

/** 向きを確かめる表の説明。同じ宣言を回したものが turns マスずつ並ぶ */
function buildTurnsPrompt(count, turns) {
  return [
    `This image is a table of ${count} cells with printed gray headers "No.1" to "No.${count}". Each cell shows a handwritten page declaration from a notebook, drawn with a digital pen.`,
    `The cells come in groups of ${turns} (No.1–${turns}, No.${turns + 1}–${2 * turns}, ...). The cells in one group show the same handwriting turned by different angles; usually exactly one of them is upright.`,
    "Read every cell as it appears, without turning it in your head, and answer with JSON only.",
    "",
    `A valid declaration is an optional single capital letter, ${GREEK.join(" ")} (Greek capitals) or ${LATIN.join(" ")} (Latin capitals), followed by 1 to 4 digits ("Δ6", "Σ01", "12", keep leading zeros), or a check mark (a large "×" or an "α"-like loop), answered as "check".`,
    'Answer "!" for a cell whose handwriting is not upright. Parts crossed out or scribbled over were cancelled: ignore them. A tiny dot is noise.',
    "",
    `Answer format: one JSON object whose keys are "1" to "${count}" and whose values are the readings or "!", e.g. {"1": "!", "2": "Δ7", "3": "!"}. Add "?" at the end of a reading only when you are not sure of it. No other text.`,
  ].join("\n");
}

/** 答えの形（"1"〜"count" をキー、読みを値にした 1 つのオブジェクト）。番号の抜けを API の側でも防ぐ */
function schema(count) {
  const properties = {};
  for (let i = 1; i <= count; i++) properties[String(i)] = { type: "STRING" };
  return { type: "OBJECT", properties, required: Object.keys(properties), propertyOrdering: Object.keys(properties) };
}

function requestBody(png, prompt, count, resolution = DEFAULT_RESOLUTION) {
  const image = { inline_data: { mime_type: "image/png", data: png } };
  if (resolution) image.mediaResolution = { level: "media_resolution_" + resolution };
  return {
    contents: [{ role: "user", parts: [{ text: prompt }, image] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: schema(count) },
  };
}

/** API の答えから、マスごとの {read, sure} か {error} の配列（長さ count、No.1 が先頭）を取り出す。全体が読めなければ例外。
 *  灰色の回がある答え "Σ5>Δ01" は {read: "Δ01", earlier: "Σ5"}、"x>Δ01" は {read: "Δ01", earlier: null, cancelled: true}。
 *  読みの末尾の "?" は「自信がない」の印（sure: false） */
function parseResponse(json, count) {
  const text = (json?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim();
  if (!text) {
    const why = json?.promptFeedback?.blockReason || json?.candidates?.[0]?.finishReason || "空の答え";
    throw new Error(`答えがありません（${why}）`);
  }
  let o;
  try { o = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { throw new Error("答えを JSON として読めません: " + text.slice(0, 80)); }
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("答えの形が違います");
  const out = [];
  for (let no = 1; no <= count; no++) {
    const v = o[String(no)];
    if (typeof v !== "string") { out.push({ error: "答えにこの番号がありません" }); continue; }
    let read = v.normalize("NFC").replace(/\s+/g, "");
    if (read === "!") { out.push({ turned: true }); continue; }
    // "前の回>最後の回"（前の回が消してあれば "x>…"）
    const parts = read.split(/[>＞]/);
    if (parts.length > 2) { out.push({ error: `宣言の形ではない答え: ${read}` }); continue; }
    const sure = !/[?？]/.test(read);
    const clean = v => v.replace(/[?？]+$/, "");
    read = clean(parts[parts.length - 1]).replace(/^Υ(?=\d)/, "Y");   // Υ は Y にまとめる
    if (!isRead(read)) { out.push({ error: `宣言の形ではない答え: ${read || "（空）"}` }); continue; }
    if (parts.length === 1) { out.push({ read, sure }); continue; }
    const e = clean(parts[0]).replace(/^Υ(?=\d)/, "Y");
    if (/^[xX×]$/.test(e)) out.push({ read, sure, earlier: null, cancelled: true });
    else if (isRead(e) && e !== "none") out.push({ read, sure, earlier: e === read ? null : e });
    else out.push({ read, sure });
  }
  return out;
}

// 混み合い（503）・回数の上限（429）・一時的なサーバーの失敗は、間隔を広げながら聞き直す。
// それでも駄目なら、予備のモデルに切り替えて同じことをする（無料枠の上限はモデルごとなので、切り替えると通ることが多い）
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_DELAYS_MS = [2000, 5000, 12000];
// 予備は Flash 系だけにする（Flash-Lite は宣言の手書きをうまく読めなかった）
const DEFAULT_FALLBACKS = ["gemini-3.6-flash", "gemini-3.5-flash"];
const isLite = m => /flash-lite/i.test(m);
// 1 回の問い合わせを待つ上限。混み合うと応答がひどく遅れたり、接続が切れたりする（Safari では「Load failed」）。そのときは通信の失敗として聞き直す
const TIMEOUT_MS = 90000;

/** 答えの retryDelay（"30s"）か Retry-After を ms で。なければ null */
function serverDelay(r, json) {
  const d = (json?.error?.details || []).find(x => x?.retryDelay)?.retryDelay;
  const m = typeof d === "string" && d.match(/^(\d+(?:\.\d+)?)s$/);
  if (m) return Math.round(parseFloat(m[1]) * 1000);
  const h = r?.headers?.get?.("retry-after");
  return h && /^\d+$/.test(h) ? parseInt(h, 10) * 1000 : null;
}

/** 1 つのモデルに 1 回聞く（解像度の指定を受け付けないときは、指定を外して聞き直す）。失敗は例外（status つき。通信の失敗は status 0） */
async function askOnce({ key, model, png, count, previous, turns = 0, gray = false, resolution, fetchImpl, timeoutMs = TIMEOUT_MS }) {
  const call = async res => {
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), timeoutMs) : null;
    try {
      let r;
      try {
        r = await fetchImpl(ENDPOINT + encodeURIComponent(model) + ":generateContent", {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify(requestBody(png, buildPrompt({ count, previous, turns, gray }), count, res)),
          referrerPolicy: "no-referrer",
          ...(ac ? { signal: ac.signal } : {}),
        });
      } catch (x) {
        const timedOut = ac?.signal.aborted;
        const e = new Error(timedOut ? `Gemini API から ${Math.round(timeoutMs / 1000)} 秒たっても答えがありません` : `Gemini API に届きません（${x.message}）`);
        e.status = 0; throw e;
      }
      let json = null;
      try { json = await r.json(); } catch {}
      return { r, json };
    } finally { if (timer) clearTimeout(timer); }
  };
  let used = resolution, { r, json } = await call(used);
  if (!r.ok && r.status === 400 && used && /resolution/i.test(json?.error?.message || "")) { used = ""; ({ r, json } = await call(used)); }
  if (!r.ok) {
    const e = new Error(`Gemini API のエラー ${r.status}${json?.error?.message ? ": " + json.error.message : ""}`);
    e.status = r.status; e.delay = serverDelay(r, json);
    throw e;
  }
  const out = parseResponse(json, count);
  out.resolution = used;
  return out;
}

/** 1 枚の表を聞く。混み合いなどは間隔を広げて聞き直し、駄目なら fallbacks のモデルに切り替える。
 *  答えの model に実際に答えたモデル、resolution に実際の解像度の指定を入れる。すべて失敗したら最後の例外（tried に試したモデル） */
async function ask({ key, model = DEFAULT_MODEL, fallbacks = DEFAULT_FALLBACKS, png, count, previous = null, turns = 0, gray = false, resolution = DEFAULT_RESOLUTION,
  fetchImpl = (typeof fetch !== "undefined" ? fetch : null), sleep = ms => new Promise(r => setTimeout(r, ms)), onRetry = null, timeoutMs = TIMEOUT_MS }) {
  if (!key) throw new Error("API キーがありません");
  const models = [model, ...fallbacks.filter(m => m && m !== model)].filter((m, i, a) => a.indexOf(m) === i);
  let last = null;
  for (const m of models) {
    for (let attempt = 0; ; attempt++) {
      try {
        const out = await askOnce({ key, model: m, png, count, previous, turns, gray, resolution, fetchImpl, timeoutMs });
        out.model = m;
        return out;
      } catch (e) {
        last = e;
        const retryable = e.status === 0 || RETRY_STATUS.has(e.status);
        if (!retryable) break;
        if (attempt >= RETRY_DELAYS_MS.length) break;
        const wait = Math.min(60000, Math.max(RETRY_DELAYS_MS[attempt], e.delay || 0));
        if (onRetry) onRetry({ model: m, status: e.status, attempt: attempt + 1, wait });
        await sleep(wait);
      }
    }
    // 400・401・403 などはモデルを替えても直らない（キーや形の誤り）。404 はそのモデルがないだけなので次へ
    if (!(last.status === 0 || last.status === 404 || RETRY_STATUS.has(last.status))) break;
  }
  if (last.status === 429) last.message = "無料枠の上限に達しました（予備のモデルでも同じでした。しばらく待つか、明日また試してください）";
  else if (last.status === 503) last.message = "Gemini が混み合っています（予備のモデルでも同じでした）";
  else if (last.status === 0) last.message += "（予備のモデルでも同じでした。通信が不安定か、Gemini が混み合っています）";
  last.tried = models;
  throw last;
}

// 向きが違うと答えたマスは、残りの 3 通りの向きに回して、もう 1 回だけ聞く（その表はマスを 3 倍使う）
const TURNS = [180, 90, 270];
/** 向きを確かめる表の答え（turns マスずつ）から、各宣言の読みを選ぶ。自信ありの読みを先に、同じなら TURNS の順で */
function pickTurns(res, groups, turns = TURNS.length) {
  const out = [];
  for (let g = 0; g < groups; g++) {
    const cands = res.slice(g * turns, (g + 1) * turns).map((r, k) => ({ ...r, turn: TURNS[k] })).filter(r => r.read);
    const best = cands.find(r => r.sure) || cands[0];
    out.push(best ? { read: best.read, sure: !!best.sure && cands.filter(r => r.sure && r.read !== best.read).length === 0, turn: best.turn }
      : { error: "どの向きでも読めませんでした" });
  }
  return out;
}

/** 読む宣言（添字の昇順）を、それぞれ前後の宣言といっしょに入れた表の範囲にまとめる。1 枚に入る宣言はまとめて 1 回にする */
function windowsFor(targets, n, max = SHEET.maxCells) {
  const out = [];
  for (const i of [...targets].sort((a, b) => a - b)) {
    if (out.length && i < out[out.length - 1][1]) continue;
    out.push(windowAround(i, n, max));
  }
  return out;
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

const api = { isLite, SESSION_GAP_MS, earlierFlags, GRAY, TURNS, pickTurns, DEFAULT_FALLBACKS, RETRY_DELAYS_MS, LAYOUTS, layoutFor, DEFAULT_MODEL, DEFAULT_RESOLUTION, windowsFor, ENDPOINT, SHEET, sheetScale, placeCell, sheetSize, renderSheet, buildPrompt, schema, requestBody, parseResponse, ask, chunks, windowAround, isRead };
if (typeof module !== "undefined" && module.exports) module.exports = api;
else root.PenLLM = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
