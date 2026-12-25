/**
 * Hades' Star: Dark Nebula — 100% Client-Side Artifact Scanner
 *
 * Runs completely in the browser (GitHub Pages compatible, zero backend):
 *  - Tesseract.js (WASM) for Shipments text: planet name, artifact type, level, boost %
 *  - Pure Canvas / Float32Array computer vision for QS badge detection, Light vs Dark
 *    classification, and polarity-invariant 32x32 silhouette matching against all 60
 *    HadesSpace module icons.
 */

const ARTIFACT_TYPES = "MINER|COMBAT|DRONE|SHIELD|WEAPON|TRADE|SUPPORT|TRANSPORT";
const ARTIFACT_TYPE_NAMES = ARTIFACT_TYPES.split("|");
// A thin debug outline can cover or replace the first letter of the type word, so accept any
// one leading character before the rest of the type name (WEAPON, EAPON or JOMBAT).
const ARTIFACT_TYPE_PATTERN = ARTIFACT_TYPE_NAMES.map((t) => `\\w?${t.slice(1)}`).join("|");
const ARTIFACT_TYPE_RE = new RegExp(`\\b(${ARTIFACT_TYPE_PATTERN})\\s*ARTIFACT\\b`, "i");
const SPLIT_ARTIFACT_TYPE_RE = new RegExp(`^(${ARTIFACT_TYPE_PATTERN})$`, "i");
function canonicalArtifactType(word) {
  const upper = (word || "").toUpperCase();
  return ARTIFACT_TYPE_NAMES.find((type) => upper === type || upper.endsWith(type.slice(1))) || null;
}
const LEVEL_RE = /L[E3][VW][E3][LI1]\s*(\d{1,2})/i;
const BOOST_RE = /(\d{2,4})\s*%/;
// No artifact in the game has a boost above this, so a higher reading is an OCR error.
const MAX_BOOST_PCT = 360;
const TONS_RE = /\b(\d{1,3})\s*tons?\b/i;
// Official Hades' Star: Dark Nebula artifact weight (tons) -> possible level(s) from HadesSpace artifacts.md
const TONS_TO_LEVELS = {
  1: [1],
  2: [2, 3],
  3: [4],
  4: [5],
  5: [6],
  6: [7],
  7: [8],
  8: [9],
  20: [10],
  40: [11],
  50: [12],
};

const LEVEL_TO_TONS = Object.fromEntries(
  Object.entries(TONS_TO_LEVELS).flatMap(([tons, levels]) => levels.map((level) => [level, Number(tons)]))
);

function resolveShipmentLevel(ocrLevel, tons) {
  const validOcr = ocrLevel >= 1 && ocrLevel <= 12 ? ocrLevel : 0;
  const tonsLevels = tons && TONS_TO_LEVELS[tons] ? TONS_TO_LEVELS[tons] : null;
  if (tonsLevels) {
    if (validOcr && tonsLevels.includes(validOcr)) {
      return validOcr; // Both factors agree!
    }
    if (tonsLevels.length === 1) {
      return tonsLevels[0]; // Unique weight overrides missing or misread dim LEVEL OCR
    }
    // 2 tons -> Level 2 or 3: keep OCR if valid, else 0
    return validOcr;
  }
  return validOcr;
}

const TYPE_ORDER = {
  Weapon: 0,
  Shield: 1,
  Combat: 2,
  Drone: 3,
  Miner: 4,
  Trade: 5,
  Support: 6,
  Transport: 7,
};

// Clear badges match their icon well above this. Below it the tech name is only a best guess.
const QS_CERTAIN_SCORE = 0.6;

let qsTemplatesPromise = null;
let ocrWorkerPromise = null;

// ---------------------------------------------------------------------------
// 1. Silhouette math (exact JS port of hs_arts.py)
// ---------------------------------------------------------------------------

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = Float32Array.from(arr).sort();
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

function resizeBilinear(src, sw, sh, dw, dh) {
  const dst = new Float32Array(dw * dh);
  const scaleX = sw / dw;
  const scaleY = sh / dh;
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, (y + 0.5) * scaleY - 0.5);
    const y0 = Math.max(0, Math.floor(sy));
    const y1 = Math.min(sh - 1, y0 + 1);
    const fy = Math.max(0, sy - y0);
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, (x + 0.5) * scaleX - 0.5);
      const x0 = Math.max(0, Math.floor(sx));
      const x1 = Math.min(sw - 1, x0 + 1);
      const fx = Math.max(0, sx - x0);
      const v00 = src[y0 * sw + x0];
      const v10 = src[y0 * sw + x1];
      const v01 = src[y1 * sw + x0];
      const v11 = src[y1 * sw + x1];
      const top = v00 + (v10 - v00) * fx;
      const bot = v01 + (v11 - v01) * fx;
      dst[y * dw + x] = top + (bot - top) * fy;
    }
  }
  return dst;
}

function normalizeForegroundCanvas(fg, w, h) {
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (fg[y * w + x] > 0.2) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  let cw = w, ch = h, cropped = fg;
  if (maxX >= minX && maxY >= minY) {
    cw = maxX - minX + 1;
    ch = maxY - minY + 1;
    cropped = new Float32Array(cw * ch);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        cropped[y * cw + x] = fg[(minY + y) * w + (minX + x)];
      }
    }
  }

  const side = Math.max(cw, ch, 1);
  const pad = Math.round(side * 0.15);
  const full = side + 2 * pad;
  const canvas = new Float32Array(full * full);
  const ox = pad + Math.floor((side - cw) / 2);
  const oy = pad + Math.floor((side - ch) / 2);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      canvas[(oy + y) * full + (ox + x)] = cropped[y * cw + x];
    }
  }
  return resizeBilinear(canvas, full, full, 32, 32);
}

function nccScore(a, b) {
  const n = a.length;
  let meanA = 0, meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= n;
  meanB /= n;
  let num = 0, denA = 0, denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const denom = Math.sqrt(denA * denB);
  return denom > 1e-6 ? num / denom : 0;
}

function rgbaToGray(data, w, h) {
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return gray;
}

function badgeGrayToSilhouette(gray, w, h, isLight) {
  const pad = Math.max(2, Math.floor(Math.min(w, h) / 8));
  let x0 = 0, y0 = 0, cw = w, ch = h;
  if (w > pad * 2 + 4 && h > pad * 2 + 4) {
    x0 = pad;
    y0 = pad;
    cw = w - pad * 2;
    ch = h - pad * 2;
  }
  const inner = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const v = gray[(y0 + y) * w + (x0 + x)];
      inner[y * cw + x] = isLight ? 255 - v : v;
    }
  }
  const base = percentile(inner, isLight ? 20 : 25);
  let maxVal = 0;
  for (let i = 0; i < inner.length; i++) {
    const v = Math.max(0, inner[i] - base);
    inner[i] = v;
    if (v > maxVal) maxVal = v;
  }
  if (maxVal > 1e-3) {
    for (let i = 0; i < inner.length; i++) inner[i] /= maxVal;
  }
  return normalizeForegroundCanvas(inner, cw, ch);
}

function inferBadgePolarity(gray) {
  if (!gray.length) return null;
  let sum = 0;
  for (let i = 0; i < gray.length; i++) sum += gray[i];
  const mean = sum / gray.length;
  let vsum = 0;
  for (let i = 0; i < gray.length; i++) {
    const d = gray[i] - mean;
    vsum += d * d;
  }
  const std = Math.sqrt(vsum / gray.length);
  const p15 = percentile(gray, 15);
  const p85 = percentile(gray, 85);

  if (mean >= 120 && p85 >= 180) return "Light";
  if (std >= 5.0 && p15 <= 24.0) return "Dark";
  return null;
}

function rgbaToValue(data, w, h) {
  const val = new Float32Array(w * h);
  for (let i = 0, p = 0; i < val.length; i++, p += 4) {
    val[i] = Math.max(data[p], data[p + 1], data[p + 2]);
  }
  return val;
}

function tightenBadgeBox(ctx, imgW, imgH, sx0, sy0, sx1, sy1) {
  const x0 = Math.max(0, Math.min(Math.round(sx0), imgW - 1));
  const y0 = Math.max(0, Math.min(Math.round(sy0), imgH - 1));
  const x1 = Math.max(x0 + 1, Math.min(Math.round(sx1), imgW));
  const y1 = Math.max(y0 + 1, Math.min(Math.round(sy1), imgH));
  const sw = x1 - x0;
  const sh = y1 - y0;
  if (sw < 12 || sh < 12) return null;

  const imgData = ctx.getImageData(x0, y0, sw, sh).data;
  const gray = rgbaToGray(imgData, sw, sh);
  const val = rgbaToValue(imgData, sw, sh);

  function extractSub(arr, bx0, by0, bx1, by1) {
    const bw = bx1 - bx0;
    const bh = by1 - by0;
    const sub = new Float32Array(bw * bh);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        sub[y * bw + x] = arr[(by0 + y) * sw + (bx0 + x)];
      }
    }
    return { sub, bw, bh };
  }

  // 1. Check Light QS badge (bright white rounded square). The red channel is checked so the
  // cyan scrollbar beside the last card, which is just as bright, does not stretch the crop.
  // Only the largest connected bright area counts, so highlights on a nearby pink or yellow ring
  // do not stretch it either.
  const bright = new Uint8Array(sw * sh);
  for (let i = 0; i < bright.length; i++) {
    if (gray[i] >= 205 && imgData[i * 4] >= 190) bright[i] = 1;
  }
  let lCount = 0, lx0 = sw, ly0 = sh, lx1 = -1, ly1 = -1;
  for (let start = 0; start < bright.length; start++) {
    if (!bright[start]) continue;
    bright[start] = 0;
    const stack = [start];
    let count = 0, bx0 = sw, by0 = sh, bx1 = -1, by1 = -1;
    while (stack.length) {
      const i = stack.pop();
      const x = i % sw;
      const y = (i - x) / sw;
      count++;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
      const neighbours = [x > 0 ? i - 1 : -1, x < sw - 1 ? i + 1 : -1, i - sw, i + sw];
      for (const n of neighbours) {
        if (n >= 0 && n < bright.length && bright[n]) {
          bright[n] = 0;
          stack.push(n);
        }
      }
    }
    if (count > lCount) {
      lCount = count;
      [lx0, ly0, lx1, ly1] = [bx0, by0, bx1, by1];
    }
  }
  if (lCount >= sw * sh * 0.12) {
    const bw = lx1 - lx0 + 1;
    const bh = ly1 - ly0 + 1;
    if (bw >= 14 && bh >= 14 && bw / bh >= 0.65 && bw / bh <= 1.55) {
      const { sub } = extractSub(gray, lx0, ly0, lx1 + 1, ly1 + 1);
      if (inferBadgePolarity(sub) === "Light") {
        return {
          bbox: [x0 + lx0, y0 + ly0, x0 + lx1 + 1, y0 + ly1 + 1],
          polarity: "Light",
          gray: sub,
          w: bw,
          h: bh,
        };
      }
    }
  }

  // 2. Check dimmed Light QS badge. Shipments that cannot be selected are drawn faded, which turns the
  // white square into a flat neutral grey (about 140). Requiring a mostly solid square rejects other greys.
  let gCount = 0, gx0 = sw, gy0 = sh, gx1 = -1, gy1 = -1;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const p = (y * sw + x) * 4;
      const g = gray[y * sw + x];
      const spread = val[y * sw + x] - Math.min(imgData[p], imgData[p + 1], imgData[p + 2]);
      if (g >= 125 && g <= 155 && spread <= 14) {
        gCount++;
        if (x < gx0) gx0 = x;
        if (x > gx1) gx1 = x;
        if (y < gy0) gy0 = y;
        if (y > gy1) gy1 = y;
      }
    }
  }
  if (gCount >= sw * sh * 0.12) {
    const bw = gx1 - gx0 + 1;
    const bh = gy1 - gy0 + 1;
    if (bw >= 14 && bh >= 14 && bw / bh >= 0.65 && bw / bh <= 1.55 && gCount >= bw * bh * 0.55) {
      const { sub } = extractSub(gray, gx0, gy0, gx1 + 1, gy1 + 1);
      return {
        bbox: [x0 + gx0, y0 + gy0, x0 + gx1 + 1, y0 + gy1 + 1],
        polarity: "Light",
        gray: sub,
        w: bw,
        h: bh,
      };
    }
  }

  // 3. Check Dark QS badge (black rounded square darker than panel). Selected rows are drawn brighter,
  // so measure darkness against the surrounding panel and follow the largest dark area.
  const darkMask = new Uint8Array(sw * sh);
  const darkCutoff = percentile(gray, 50) * 0.7;
  for (let i = 0; i < darkMask.length; i++) {
    if (gray[i] <= darkCutoff) darkMask[i] = 1;
  }
  let dCount = 0, dx0 = sw, dy0 = sh, dx1 = -1, dy1 = -1;
  for (let start = 0; start < darkMask.length; start++) {
    if (!darkMask[start]) continue;
    darkMask[start] = 0;
    const stack = [start];
    let count = 0, bx0 = sw, by0 = sh, bx1 = -1, by1 = -1;
    while (stack.length) {
      const i = stack.pop();
      const x = i % sw;
      const y = (i - x) / sw;
      count++;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
      const neighbours = [x > 0 ? i - 1 : -1, x < sw - 1 ? i + 1 : -1, i - sw, i + sw];
      for (const n of neighbours) {
        if (n >= 0 && n < darkMask.length && darkMask[n]) {
          darkMask[n] = 0;
          stack.push(n);
        }
      }
    }
    if (count > dCount) {
      dCount = count;
      [dx0, dy0, dx1, dy1] = [bx0, by0, bx1, by1];
    }
  }
  if (dCount >= sw * sh * 0.12) {
    const bw = dx1 - dx0 + 1;
    const bh = dy1 - dy0 + 1;
    if (bw >= 14 && bh >= 14 && bw / bh >= 0.65 && bw / bh <= 1.55) {
      const { sub: subGray } = extractSub(gray, dx0, dy0, dx1 + 1, dy1 + 1);
      if (inferBadgePolarity(subGray) === "Dark") {
        // Use max(R,G,B) for Dark QS badges so purple/blue/red icons stay bright and crisp
        const { sub: subVal } = extractSub(val, dx0, dy0, dx1 + 1, dy1 + 1);
        return {
          bbox: [x0 + dx0, y0 + dy0, x0 + dx1 + 1, y0 + dy1 + 1],
          polarity: "Dark",
          gray: subVal,
          w: bw,
          h: bh,
        };
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 2. Load 60 HadesSpace QS Icons from ./qs_icons/
// ---------------------------------------------------------------------------

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
    img.src = url;
  });
}

export function loadQsTemplates(basePath = "qs_icons") {
  if (qsTemplatesPromise) return qsTemplatesPromise;
  qsTemplatesPromise = (async () => {
    const resp = await fetch(`${basePath}/silhouettes.json?v=8`);
    if (!resp.ok) throw new Error(`Failed to load ${basePath}/silhouettes.json (${resp.status})`);
    const data = await resp.json();
    const templates = [];
    for (const entry of data.modules || []) {
      const bin = atob(entry.sil_b64);
      const sil = new Float32Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        sil[i] = bin.charCodeAt(i) / 255;
      }
      templates.push({
        id: entry.id,
        name: entry.name,
        artifactType: entry.artifact_type || null,
        qsEnabled: Boolean(entry.light_qs || entry.dark_qs),
        silhouette: sil,
      });
    }
    return templates;
  })().catch((err) => {
    qsTemplatesPromise = null; // let the next scan try again
    throw err;
  });
  return qsTemplatesPromise;
}

function matchQsTech(badgeGray, bw, bh, polarity, templates, artifactType, threshold = 0.45) {
  if (!templates.length) return { name: null, score: 0 };
  const sil = badgeGrayToSilhouette(badgeGray, bw, bh, polarity === "Light");
  let bestName = null;
  let bestRaw = -1;
  let bestRank = -1;
  let isPossible = false; // Can this artifact type have the matched tech?
  for (const t of templates) {
    const raw = nccScore(sil, t.silhouette);
    if (raw < threshold) continue; // Validate threshold BEFORE applying ranking priors
    let bonus = 0;
    if (t.qsEnabled) bonus += 0.06;
    const isSameType = Boolean(artifactType && t.artifactType && t.artifactType.toLowerCase() === artifactType.toLowerCase());
    if (isSameType) bonus += 0.06;
    const rank = raw + bonus;
    if (rank > bestRank) {
      bestRank = rank;
      bestRaw = raw;
      bestName = t.name;
      isPossible = isSameType && t.qsEnabled;
    }
  }
  return bestName !== null
    ? { name: bestName, score: bestRaw, isPossible }
    : { name: null, score: 0, isPossible: false };
}

// ---------------------------------------------------------------------------
// 3. Tesseract.js Worker + Contrast-Boosted Preprocessing
// ---------------------------------------------------------------------------

// Runs the page's Tesseract.js script tag again, for when it failed to download with the page
function reloadTesseractScript() {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = document.querySelector('script[src*="tesseract"]').src;
    script.onload = resolve;
    script.onerror = () => {
      script.remove();
      reject(new Error("Tesseract.js failed to load from CDN."));
    };
    document.head.append(script);
  });
}

export async function getOcrWorker(onProgress) {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      if (onProgress) onProgress("Loading OCR engine (first visit downloads ~12 MB)...");
      if (typeof Tesseract === "undefined") await reloadTesseractScript();
      return new Promise((resolve, reject) => {
        Tesseract.createWorker("eng", 1, {
          logger: (m) => {
            if (onProgress && m.status && typeof m.progress === "number") {
              const pct = Math.round(m.progress * 100);
              if (m.status.includes("loading") || m.status.includes("initializing")) {
                onProgress(`OCR: ${m.status} (${pct}%)`);
              }
            }
          },
          // If the language data fails to download, createWorker never settles and only this is called
          errorHandler: reject,
        }).then(resolve, reject);
      });
    })().catch((err) => {
      ocrWorkerPromise = null; // let the next scan try again
      console.warn("OCR engine failed to load:", err);
      throw new Error("The OCR engine did not load. Check your internet connection, then scan again.");
    });
  }
  return ocrWorkerPromise;
}

function buildPreprocessedOcrCanvas(srcCanvas) {
  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const dst = document.createElement("canvas");
  dst.width = w;
  dst.height = h;
  const sctx = srcCanvas.getContext("2d", { willReadFrequently: true });
  const dctx = dst.getContext("2d", { willReadFrequently: true });
  const img = sctx.getImageData(0, 0, w, h);
  const d = img.data;

  // Invert dark-mode UI to crisp dark text on white background for Tesseract
  // Background is ~24..32; faint LEVEL text peaks at ~86..114; ARTIFACT & % text at ~138..210
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    let v = 255 - ((g - 32) * 255) / (135 - 32);
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  dctx.putImageData(img, 0, 0);
  return dst;
}

function extractOcrBoxes(ocrResult, scale = 1) {
  function scaledBounds({ x0, y0, x1, y1 }) {
    return { x0: x0 / scale, y0: y0 / scale, x1: x1 / scale, y1: y1 / scale };
  }
  const boxes = [];
  const lines = ocrResult?.data?.lines || [];
  for (const line of lines) {
    const text = (line.text || "").trim();
    if (!text || !line.bbox) continue;
    const { x0, y0, x1, y1 } = scaledBounds(line.bbox);
    boxes.push({
      x0, y0, x1, y1,
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      w: Math.max(1, x1 - x0),
      h: Math.max(1, y1 - y0),
      text,
      score: (line.confidence || 0) / 100,
      words: (line.words || []).filter((w) => w.bbox).map((w) => ({ text: w.text || "", ...scaledBounds(w.bbox) })),
    });
  }
  // Also include individual words that match boost % (in case Tesseract merged a row into one line)
  const words = ocrResult?.data?.words || [];
  for (const word of words) {
    const text = (word.text || "").trim();
    if (!text || !word.bbox) continue;
    if (BOOST_RE.test(text)) {
      const { x0, y0, x1, y1 } = scaledBounds(word.bbox);
      boxes.push({
        x0, y0, x1, y1,
        cx: (x0 + x1) / 2,
        cy: (y0 + y1) / 2,
        w: Math.max(1, x1 - x0),
        h: Math.max(1, y1 - y0),
        text,
        score: (word.confidence || 0) / 100,
        isWord: true,
      });
    }
  }
  return boxes;
}

// ---------------------------------------------------------------------------
// 3b. Screen headers: planet name, tonnage used, storage count
//
// Full-page OCR merges these small lines with nearby graphics, so each one is re-read from its own
// crop, placed relative to a large title that full-page OCR reads reliably. A count or a location key
// needs two crops at different scales that agree. Otherwise it is null, never a guess.
// ---------------------------------------------------------------------------

function extractWords(ocrResult, scale = 1) {
  return (ocrResult?.data?.words || [])
    .filter((word) => word.bbox && (word.text || "").trim())
    .map(({ text, bbox }) => ({
      text: text.toUpperCase().replace(/[^A-Z]/g, ""),
      x0: bbox.x0 / scale,
      y0: bbox.y0 / scale,
      x1: bbox.x1 / scale,
      y1: bbox.y1 / scale,
    }));
}

/** Find consecutive words of a phrase that sit side by side on one line. */
function findPhrases(words, phrase) {
  const found = [];
  for (const first of words) {
    if (first.text !== phrase[0]) continue;
    const parts = [first];
    for (const text of phrase.slice(1)) {
      const last = parts[parts.length - 1];
      const height = first.y1 - first.y0;
      const next = words.find((word) =>
        word.text === text &&
        word.x0 >= last.x1 - height * 0.3 &&
        word.x0 - last.x1 <= height * 1.2 &&
        Math.abs(word.y1 - first.y1) <= height * 0.9
      );
      if (!next) break;
      parts.push(next);
    }
    if (parts.length === phrase.length) {
      found.push({ x0: first.x0, y0: first.y0, x1: parts[parts.length - 1].x1, y1: first.y1 });
    }
  }
  return found;
}

/** Locate the Shipments panel header. `unit` is the width of its SHIPMENTS title. */
function findShipmentsHeader(words) {
  const title = words.filter((word) => word.text === "SHIPMENTS").sort((a, b) => a.y0 - b.y0)[0];
  if (title) return { cx: (title.x0 + title.x1) / 2, top: title.y1 - (title.x1 - title.x0) * 0.155, unit: title.x1 - title.x0, title };
  // The column headings below the title give the same geometry.
  const left = words.find((word) => word.text === "SHIPMENT");
  const right = left && words.find((word) => word.text === "REWARD" && Math.abs(word.y1 - left.y1) <= left.y1 - left.y0);
  if (!right) return null;
  const unit = (right.x1 - left.x0) / 3.32;
  return { cx: (left.x0 + right.x1) / 2 + unit * 0.018, top: left.y0 - unit * 0.704, unit };
}

const CROP_PADDING = 20;

/** Upscale a header crop to dark text on white. `isInk` marks the text pixels, without the white border. */
function renderHeaderCrop(srcCanvas, { x0, y0, x1, y1 }, capHeight, targetCapHeight) {
  const sx = Math.max(0, Math.round(x0));
  const sy = Math.max(0, Math.round(y0));
  const cw = Math.min(srcCanvas.width, Math.round(x1)) - sx;
  const ch = Math.min(srcCanvas.height, Math.round(y1)) - sy;
  // A header that runs off the screenshot is not readable as a whole.
  if (cw < 12 || ch < capHeight || y0 < -1 || capHeight < 5) return null;

  const scale = targetCapHeight / capHeight;
  const pad = CROP_PADDING;
  const w = Math.round(cw * scale);
  const h = Math.round(ch * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w + pad * 2;
  canvas.height = h + pad * 2;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(srcCanvas, sx, sy, cw, ch, pad, pad, w, h);

  const img = ctx.getImageData(pad, pad, w, h);
  const gray = rgbaToGray(img.data, w, h);
  const background = percentile(gray, 50);
  const range = Math.max(18, percentile(gray, 99.5) - background);
  const lo = background + range * 0.15;
  const hi = background + range * 0.9;
  const isInk = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const v = Math.max(0, Math.min(255, 255 - ((gray[i] - lo) * 255) / (hi - lo)));
    img.data[p] = img.data[p + 1] = img.data[p + 2] = v;
    if (v < 140) isInk[i] = 1;
  }
  ctx.putImageData(img, pad, pad);

  return { canvas, isInk, w, h, capHeight: targetCapHeight };
}

async function recognizeLine(canvas, worker, whitelist) {
  await worker.setParameters({ tessedit_pageseg_mode: "7", tessedit_char_whitelist: whitelist });
  try {
    return ((await worker.recognize(canvas))?.data?.text || "").trim();
  } finally {
    await worker.setParameters({ tessedit_pageseg_mode: "3", tessedit_char_whitelist: "" });
  }
}

/** Read a header crop at up to three scales and return the first value that two of them agree on. */
async function readAgreedHeader(srcCanvas, box, capHeight, worker, whitelist, parse) {
  const seen = new Set();
  for (const targetCapHeight of [32, 44, 26]) {
    const crop = renderHeaderCrop(srcCanvas, box, capHeight, targetCapHeight);
    if (!crop) return null;
    const value = parse(await recognizeLine(crop.canvas, worker, whitelist));
    if (value && seen.has(value)) return value;
    if (value) seen.add(value);
  }
  return null;
}

// OCR confidence (0-100) a planet name reading needs when another crop size agrees with it, and when none does.
const MIN_AGREED_CONFIDENCE = 50;
const MIN_LONE_CONFIDENCE = 70;

/** Tidy one reading of a planet name. Players can type any name, so the text itself is not validated. */
function cleanPlanetName(text) {
  const name = text
    .replace(/\s+/g, " ")
    .trim()
    // A lone I, II or III reads as a mix of I, l and |. Digits are kept, as the name may have them.
    .replace(/ [Il|]{1,3}$/, (numeral) => " " + "I".repeat(numeral.length - 1));
  return /[\p{L}\p{N}]/u.test(name) ? name : null;
}

/** Find where the white letters of a title end. OCR boxes can reach well below them. */
function findTitleBottom(ctx, { x0, y0, x1, y1 }) {
  const left = Math.max(0, Math.round(x0));
  const top = Math.max(0, Math.round(y0));
  const w = Math.round(x1) - left;
  const h = Math.round(y1) - top;
  if (w < 1 || h < 1) return y1;
  const data = ctx.getImageData(left, top, w, h).data;
  for (let y = h - 1; y >= 0; y--) {
    let white = 0;
    // The planet name and the bar below the title are blue, so their red stays low.
    for (let x = 0; x < w; x++) if (data[(y * w + x) * 4] > 200) white++;
    if (white >= w * 0.08) return top + y + 1;
  }
  return y1;
}

/**
 * List the characters in a crop from left to right by their connected ink. Dots and accents join their letter.
 * For each, area is the size of its largest part and topArea the size of its highest part.
 */
function findGlyphs({ isInk, w, h, capHeight }) {
  const seen = new Uint8Array(isInk);
  const parts = [];
  for (let start = 0; start < seen.length; start++) {
    if (!seen[start]) continue;
    seen[start] = 0;
    const stack = [start];
    const part = { x0: w, x1: 0, y0: Math.floor(start / w), area: 0, parts: 1 };
    while (stack.length) {
      const i = stack.pop();
      const x = i % w;
      const y = (i - x) / w;
      part.x0 = Math.min(part.x0, x);
      part.x1 = Math.max(part.x1, x + 1);
      part.area++;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
          if (!seen[ny * w + nx]) continue;
          seen[ny * w + nx] = 0;
          stack.push(ny * w + nx);
        }
      }
    }
    if (part.area >= capHeight * capHeight * 0.005) parts.push({ ...part, topArea: part.area });
  }
  const glyphs = [];
  for (const part of parts.sort((a, b) => a.x0 - b.x0)) {
    const last = glyphs[glyphs.length - 1];
    const overlap = last ? Math.min(last.x1, part.x1) - part.x0 : 0;
    if (last && overlap >= Math.min(last.x1 - last.x0, part.x1 - part.x0) * 0.6) {
      last.x1 = Math.max(last.x1, part.x1);
      last.parts++;
      last.area = Math.max(last.area, part.area);
      if (part.y0 < last.y0) {
        last.y0 = part.y0;
        last.topArea = part.area;
      }
    } else {
      glyphs.push({ ...part });
    }
  }
  return glyphs;
}

/**
 * Turn one reading of a planet name into a location key, or null if the reading does not fit the ink. A key
 * decides whether artifacts are merged, so a dropped or invented character, space or accent must not turn
 * one name into another. I, l, 1 and | are read as each other, so only a wide one counts as a 1. Readings of
 * accents are not reliable enough for a key.
 */
function planetKey(name, crop) {
  const glyphs = findGlyphs(crop);
  const chars = [...name.replaceAll(" ", "")];
  const margin = crop.capHeight * 0.5;
  // A name that reaches the edge of the crop or ends in dots is only the start of a longer one.
  if (!glyphs.length || glyphs[0].x0 < margin || glyphs[glyphs.length - 1].x1 > crop.w - margin) return null;
  if (glyphs.length !== chars.length || /(\.\.|\u2026)$/.test(name)) return null;

  let key = "";
  let at = 0;
  for (const [i, char] of chars.entries()) {
    const { x0, x1, parts, area, topArea } = glyphs[i];
    // The thin tail of a g can come apart from its bowl. A small part above the bowl is an accent that OCR missed.
    const isSplitG = char === "g" && topArea === area;
    if (char.normalize("NFD").length > 1 || (parts > 1 && !isSplitG && !/[ij!?:;=%]/.test(char))) return null;
    const isSpaced = name[at] === " ";
    if (isSpaced) at++;
    at += char.length;
    if (i && /[\p{L}\p{N}]{2}/u.test(chars[i - 1] + char)) {
      const gap = (x0 - glyphs[i - 1].x1) / crop.capHeight;
      if (isSpaced ? gap < 0.25 : gap > 0.5) return null;
    }
    key += (isSpaced ? " " : "") + (/[Il1|]/.test(char) ? (x1 - x0 > crop.capHeight * 0.22 ? "1" : "|") : char);
  }
  key = key
    // No lookbehind here: Safari before 16.4 cannot load a file that has one.
    .replace(/(^| )(\|+)(?= |$)/g, (_, before, numeral) => before + "i".repeat(numeral.length))
    .replaceAll("|", "l")
    .replace(/ - ?|- /g, " - "); // the spaces around a dash are too narrow to be read reliably
  return `planet:${key.toLowerCase()}`;
}

/**
 * Read the planet name under the SHIPMENTS title from crops at up to three sizes. Returns:
 *  - label: a name that two sizes agree on, else the most confident reading, or null if none is confident
 *  - key: the location key that two sizes agree on, or null
 */
async function readPlanetName(srcCanvas, ctx, { cx, top, unit, title }, worker) {
  const titleBottom = title ? findTitleBottom(ctx, title) : top + unit * 0.155;
  // The bottom is low enough for the tails of letters like g, but above the tonnage.
  const box = { x0: cx - unit * 1.15, y0: titleBottom + unit * 0.1, x1: cx + unit * 1.15, y1: titleBottom + unit * 0.28 };
  const readings = [];
  let label = null;
  let key = null;
  await worker.setParameters({ tessedit_pageseg_mode: "7" });
  try {
    for (const targetCapHeight of [44, 32, 60]) {
      const crop = renderHeaderCrop(srcCanvas, box, unit * 0.1, targetCapHeight);
      if (!crop) break;
      const { text, confidence, words = [] } = (await worker.recognize(crop.canvas)).data;
      // Text that reaches the side of the crop is cut off there, so it is not the whole name.
      const edge = CROP_PADDING + 16;
      if (words.some((w) => /[\p{L}\p{N}]/u.test(w.text) && (w.bbox.x0 < edge || w.bbox.x1 > crop.canvas.width - edge))) continue;
      const name = cleanPlanetName(text || "");
      if (!name || confidence < MIN_AGREED_CONFIDENCE) continue;
      const reading = { name, confidence, key: planetKey(name, crop) };
      if (!label && readings.some((r) => r.name === name)) label = name;
      if (!key && reading.key && readings.some((r) =>
        r.key === reading.key && Math.max(r.confidence, confidence) >= MIN_LONE_CONFIDENCE)) key = reading.key;
      readings.push(reading);
      if (label && key) break;
    }
  } finally {
    await worker.setParameters({ tessedit_pageseg_mode: "3" });
  }
  const best = readings.sort((a, b) => b.confidence - a.confidence)[0];
  if (!label && best && best.confidence >= MIN_LONE_CONFIDENCE) label = best.name;
  return { label, key };
}

function parseUsedOfCapacity(text) {
  const match = /^(\d{1,3})\/(\d{1,3})$/.exec(text.replace(/\s+/g, ""));
  if (!match || Number(match[1]) > Number(match[2]) || match[2] === "0") return null;
  return `${Number(match[1])}/${Number(match[2])}`;
}

function toTotal(usedOfCapacity, unit) {
  if (!usedOfCapacity) return null;
  const [used, capacity] = usedOfCapacity.split("/").map(Number);
  return { used, capacity, unit };
}

/** Measure how full the bar under the planet name is (0 to 1), or null if it cannot be seen. */
function readTonnageBar(ctx, imgW, imgH, { cx, top, unit }) {
  const x0 = Math.round(cx - unit * 0.47);
  const width = Math.round(unit * 0.94);
  const y0 = Math.round(top + unit * 0.45);
  const height = Math.max(3, Math.round(unit * 0.055));
  if (x0 < 0 || y0 < 0 || x0 + width > imgW || y0 + height > imgH) return null;
  const gray = rgbaToGray(ctx.getImageData(x0, y0, width, height).data, width, height);
  let row = 0;
  for (let y = 1; y < height; y++) if (gray[y * width + 2] > gray[row * width + 2]) row = y;
  const bar = gray.subarray(row * width, (row + 1) * width);
  if (bar[2] < 150) return null;
  let filled = 0;
  while (filled < width && bar[filled] >= 150) filled++;
  // The bar runs from 0.5 units left of center to 0.455 units right of it.
  return (filled + unit * 0.03) / (unit * 0.955);
}

async function readShipmentsHeader(srcCanvas, ctx, words, worker) {
  const header = findShipmentsHeader(words);
  if (!header) return { label: null, key: null, total: null };
  const { cx, top, unit } = header;
  const name = await readPlanetName(srcCanvas, ctx, header, worker);
  const used = await readAgreedHeader(
    srcCanvas,
    { x0: cx + unit * 0.53, y0: top + unit * 0.425, x1: cx + unit * 1.03, y1: top + unit * 0.545 },
    unit * 0.08, worker, "0123456789/", parseUsedOfCapacity
  );
  let total = toTotal(used, "tons");
  const filled = total && readTonnageBar(ctx, srcCanvas.width, srcCanvas.height, header);
  if (filled !== null && total && Math.abs(filled - total.used / total.capacity) > 0.03) total = null;
  return { ...name, total };
}

const STATIONS = [
  { name: "Artifact Storage Station", key: "storage-station", phrase: ["ARTIFACT", "STORAGE", "STATION"] },
  { name: "Artifact Container", key: "container", phrase: ["ARTIFACT", "CONTAINER"] },
];

/**
 * Read which station a panel of cards belongs to, and its stored count. The title must sit right
 * above the cards, because the PC client also names the selected station in a separate popup.
 */
async function readStationHeader(srcCanvas, words, cards, worker) {
  const cardW = cards.length ? Math.max(...cards.map((card) => card.w)) : 0;
  const cardsX0 = Math.min(...cards.map((card) => card.x0));
  const cardsY0 = Math.min(...cards.map((card) => card.y0));
  const isAboveCards = (box) =>
    box.y1 <= cardsY0 + cardW * 0.1 && cardsY0 - box.y1 <= cardW * 5 &&
    box.x0 >= cardsX0 - cardW * 0.6 && box.x0 <= cardsX0 + cardW * 2;

  let station = null;
  let title = null;
  for (const candidate of STATIONS) {
    const box = findPhrases(words, candidate.phrase).find(isAboveCards);
    if (box && (!title || box.y1 > title.y1)) {
      station = candidate;
      title = box;
    }
  }

  let label = findPhrases(words, ["STORED", "ARTIFACTS"]).find(isAboveCards);
  if (!label && station?.key === "storage-station") {
    const titleW = title.x1 - title.x0;
    const x0 = (title.x0 + title.x1) / 2 - titleW * 0.659;
    const cy = title.y1 + titleW * 0.186;
    label = { x0, x1: x0 + titleW * 0.447, y0: cy, y1: cy };
  }
  let total = null;
  // The Artifact Container shows no count.
  if (label && station?.key !== "container") {
    const unit = label.x1 - label.x0;
    const cy = (label.y0 + label.y1) / 2;
    const used = await readAgreedHeader(
      srcCanvas,
      { x0: label.x0 + unit * 2.3, y0: cy - unit * 0.07, x1: label.x0 + unit * 2.97, y1: cy + unit * 0.07 },
      unit * 0.095, worker, "0123456789/", parseUsedOfCapacity
    );
    total = toTotal(used, "count");
  }
  return { station, total };
}

/** Drop a total that the artifacts on screen already exceed: one of the two was misread. */
function checkTotal(total, artifacts) {
  if (!total) return null;
  const visible = total.unit === "count"
    ? artifacts.filter((a) => !a.carried).length
    : artifacts.reduce((sum, a) => sum + (a.uncertain.includes("level") ? 0 : a.tons || 0), 0);
  return visible > total.used ? null : total;
}

// ---------------------------------------------------------------------------
// Scroll position. A list that does not fit on screen has a scrollbar, whose thumb tells how long the
// list is and which part of it shows: thumb / view = view / list. A wrong position is worse than none,
// so every measure has to agree with another one, or there is no position at all.
// ---------------------------------------------------------------------------

/** Find the one thin, upright, light blue bar in [x0, x1). Any doubt gives null. */
function findScrollThumb(ctx, imgH, x0, x1) {
  const w = x1 - x0;
  if (w < 8) return null;
  const data = ctx.getImageData(x0, 0, w, imgH).data;
  const minH = Math.max(30, imgH * 0.04);
  const runs = [];
  for (let x = 0; x < w; x++) {
    for (let y = 0, start = 0; y <= imgH; y++) {
      const p = (y * w + x) * 4;
      if (y < imgH && Math.abs(data[p] - 160) <= 30 && Math.abs(data[p + 1] - 229) <= 25 && data[p + 2] >= 225) continue;
      if (y - start >= minH) runs.push({ x: x + x0, y0: start, y1: y });
      start = y + 1;
    }
  }
  const bars = [];
  for (const run of runs) {
    const bar = bars.find((other) => other.x1 === run.x && Math.abs(other.y0 - run.y0) <= 6 && Math.abs(other.y1 - run.y1) <= 6);
    if (!bar) bars.push({ x0: run.x, x1: run.x + 1, y0: run.y0, y1: run.y1 });
    else Object.assign(bar, { x1: run.x + 1, y0: Math.min(bar.y0, run.y0), y1: Math.max(bar.y1, run.y1) });
  }
  const thumbs = bars.filter((bar) => bar.x1 - bar.x0 >= 2 && bar.y1 - bar.y0 >= (bar.x1 - bar.x0) * 10);
  return thumbs.length === 1 ? thumbs[0] : null;
}

/**
 * Follow each strip [x0, x1) from `from` to `to` until its brightness changes at once, as at the edge
 * of a panel. Returns the first row past that edge, or null unless all strips agree on it.
 */
function findPanelEdge(ctx, strips, from, to, minStep) {
  const step = Math.sign(to - from);
  const top = Math.min(from, to) - 3;
  const height = Math.abs(to - from) + 7;
  const edges = strips.map(([x0, x1]) => {
    const w = x1 - x0;
    if (w < 2 || top < 0) return null;
    const gray = rgbaToGray(ctx.getImageData(x0, top, w, height).data, w, height);
    const rows = Array.from({ length: height }, (_, y) => median(gray.subarray(y * w, (y + 1) * w)));
    for (let y = from - top; y !== to - top; y += step) {
      if (Math.abs(rows[y + step] - rows[y - step]) >= minStep) {
        // Take the steepest place, because a scaled edge covers a few rows.
        const change = (at) => Math.abs(rows[at + step] - rows[at]);
        const at = change(y) >= change(y - step) ? y : y - step;
        return at + top + (step > 0 ? 1 : 0);
      }
    }
    return null;
  });
  if (edges.includes(null) || Math.max(...edges) - Math.min(...edges) > 1) return null;
  return median(edges);
}

/**
 * Turn a thumb into row numbers. `view` is the visible part of the list as [top, bottom], and `items` are
 * {row, y} with y where the item would be at the top of the list if it were in its first row.
 * Returns {firstRow, rowCount}: the place in the whole list of the items with row 0, and its length.
 */
function locateRows(thumb, [top, bottom], pitch, padding, items) {
  const viewH = bottom - top;
  const thumbH = thumb.y1 - thumb.y0;
  const slack = Math.max(2, pitch * 0.025);
  if (!items.length || thumb.y0 < top - slack || thumb.y1 > bottom + slack || thumbH < viewH * 0.15 || thumbH > viewH * 0.985) return null;
  const rows = ((viewH * viewH) / thumbH - padding) / pitch;
  const rowCount = Math.round(rows);
  // One pixel more or less of the thumb must not matter either.
  if (Math.abs(rows - rowCount) > 0.15 || rows / thumbH > 0.25) return null;

  const hiddenH = rowCount * pitch + padding - viewH;
  const offset = Math.min(1, Math.max(0, (thumb.y0 - top) / (viewH - thumbH))) * hiddenH;
  const places = items.map(({ row, y }) => (offset + y - top) / pitch - row);
  const firstRow = Math.round(median(places)) || 0; // no -0
  if (places.some((place) => Math.abs(place - firstRow) > 0.15)) return null;
  const lastRow = firstRow + Math.max(...items.map(({ row }) => row));
  return firstRow >= 0 && lastRow < rowCount ? { firstRow, rowCount } : null;
}

/** Where the visible cards of the Storage Station are in its grid. `grid` has {pill, row, col}. */
function readStorageScroll(ctx, imgW, imgH, grid, total) {
  if (!grid.length) return null;
  const left = Math.min(...grid.map(({ pill }) => pill.cx));
  const cardW = median(grid.map(({ pill }) => pill.w));
  const thumb = findScrollThumb(ctx, imgH, Math.round(left), Math.min(imgW, Math.round(left + cardW * 6.5)));
  if (!thumb) return null;
  // The bar is 3.41 columns right of the first one. This also shows that no card left of these was missed.
  const columnW = ((thumb.x0 + thumb.x1) / 2 - left) / 3.41;
  if (Math.abs(cardW / columnW - 0.62) > 0.05) return null;
  if (grid.some(({ pill, col }) => Math.abs((pill.cx - left) / columnW - col) > 0.1)) return null;

  // Between the columns there is only the panel, from the line below its title to the hydrogen bar.
  const strips = [0.5, 1.5, 2.5].map((col) => [-0.05, 0.05].map((side) => Math.round(left + (col + side) * columnW)));
  const line = findPanelEdge(ctx, strips, thumb.y0 + 2, Math.max(4, Math.round(thumb.y0 - columnW * 3)), 10);
  const bar = findPanelEdge(ctx, strips, thumb.y1 - 2, Math.min(imgH - 5, Math.round(thumb.y1 + columnW * 3)), 8);
  if (line === null || bar === null) return null;
  const scroll = locateRows(thumb, [line, bar - columnW * 0.06], columnW * 1.6, 0,
    grid.map(({ pill, row }) => ({ row, y: pill.isTopCut ? pill.y1 - cardW * 0.49 : pill.y0 })));
  if (!scroll || !total) return scroll;
  // The list has a place for every artifact that fits, and they fill it without gaps.
  const isInside = grid.every(({ row, col }) => (scroll.firstRow + row) * 4 + col < total.used);
  return isInside && scroll.rowCount >= Math.ceil(total.used / 4) && scroll.rowCount <= Math.ceil(total.capacity / 4) ? scroll : null;
}

/** Where the visible Shipments are in the list. `rows` has {row, tons, pill}. */
function readShipmentsScroll(ctx, imgW, imgH, panel, rows, total) {
  // The texts jump up and down a little from row to row, but the boost pills do not.
  const whole = rows.filter(({ pill }) => pill && !isPillCut(pill)).map(({ row, pill }) => ({ row, y: (pill.y0 + pill.y1) / 2 }));
  if (!panel || !whole.length) return null;
  const [first, last] = [whole[0], whole[whole.length - 1]];
  const rowStep = last.row > first.row ? (last.y - first.y) / (last.row - first.row) : panel.unit * 0.62;
  if (Math.abs(rowStep / panel.unit - 0.62) > 0.02) return null;
  const { cx, unit } = panel;
  const thumb = findScrollThumb(ctx, imgH, Math.round(cx + unit * 1.6), Math.min(imgW, Math.round(cx + unit * 1.9)));
  if (!thumb) return null;
  // The list is as wide as the panel, whose header and footer have another shade.
  const strips = [[thumb.x0 - unit * 0.06, thumb.x0 - unit * 0.02], [cx - unit * 1.74, cx - unit * 1.7]]
    .map((strip) => strip.map(Math.round));
  if (strips[1][0] < 0) return null;
  const header = findPanelEdge(ctx, strips, thumb.y0 + 2, Math.max(4, Math.round(thumb.y0 - imgH * 0.6)), 7);
  const footer = findPanelEdge(ctx, strips, thumb.y1 - 2, Math.min(imgH - 5, Math.round(thumb.y1 + imgH * 0.6)), 7);
  if (header === null || footer === null) return null;
  const scroll = locateRows(thumb, [header, footer - rowStep * 0.057], rowStep, rowStep * 0.057,
    whole.map(({ row, y }) => ({ row, y: y - rowStep * 0.875 })));
  if (!scroll || !total) return scroll;
  // Every shipment out of sight weighs at least a ton.
  const weight = rows.reduce((sum, { tons }) => sum + (tons || 1), 0) + scroll.rowCount - rows.length;
  return weight <= total.used ? scroll : null;
}

// ---------------------------------------------------------------------------
// 4. Main Screenshot Parser + Debug Overlay Renderer
// ---------------------------------------------------------------------------

function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : s;
}

// OCR can join the radio button or parts of the hexagon to a row's text line, which stretches its box.
// Crops are placed from these boxes, so shrink the box to the fewest words that match the pattern.
function tightenToMatch(box, pattern) {
  for (let count = 1; count <= box.words.length; count++) {
    for (let start = 0; start + count <= box.words.length; start++) {
      const run = box.words.slice(start, start + count);
      if (!pattern.test(run.map((w) => w.text).join(" "))) continue;
      const x0 = Math.min(...run.map((w) => w.x0));
      const y0 = Math.min(...run.map((w) => w.y0));
      const x1 = Math.max(...run.map((w) => w.x1));
      const y1 = Math.max(...run.map((w) => w.y1));
      return {
        ...box, x0, y0, x1, y1,
        cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0),
      };
    }
  }
  return box;
}

function findShipmentAnchors(boxes, includeSplit = false) {
  const lines = boxes.filter((box) => !box.isWord);
  const anchors = [];
  for (const box of lines) {
    let match = ARTIFACT_TYPE_RE.exec(box.text);
    let splitRowStep = 0;
    if (!match && includeSplit) {
      const type = SPLIT_ARTIFACT_TYPE_RE.exec(box.text);
      const label = type && lines.find((next) =>
        /^ARTI\s*FACT\b/i.test(next.text) &&
        next.y0 > box.y0 &&
        next.y0 - box.y0 <= box.h * 2.5 &&
        Math.abs(next.x0 - box.x0) <= box.h
      );
      if (label) {
        match = type;
        splitRowStep = (label.y0 - box.y0) * 5.3;
      }
    }
    if (match) anchors.push({ box: tightenToMatch(box, ARTIFACT_TYPE_RE), type: capitalize(canonicalArtifactType(match[1]) || match[1]), splitRowStep });
  }
  return anchors.sort((a, b) => a.box.y0 - b.box.y0);
}

function findGreenBoostPill(ctx, imgW, imgH, anchor, rowStep) {
  // Anchor strictly on anchor.x0 + rowStep (immune to Tesseract line-height / right-edge jitter)
  const sx0 = Math.max(0, Math.min(imgW - 1, Math.round(anchor.x0 + rowStep * 1.7)));
  const sx1 = Math.max(sx0 + 1, Math.min(imgW, Math.round(anchor.x0 + rowStep * 4.2)));
  const sy0 = Math.max(0, Math.min(imgH - 1, Math.round(anchor.y0 + rowStep * 0.28)));
  const sy1 = Math.max(sy0 + 1, Math.min(imgH, Math.round(anchor.y0 + rowStep * 0.96)));
  const sw = sx1 - sx0;
  const sh = sy1 - sy0;
  if (sw < 20 || sh < 12) return null;

  const data = ctx.getImageData(sx0, sy0, sw, sh).data;
  const xs = [];
  const allYs = [];
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const p = (y * sw + x) * 4;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      // Muted sage-teal boost pill background (excludes bright green Combat and cyan Shield hexagons)
      const gr = g - r;
      const br = b - r;
      const gb = Math.abs(g - b);
      if (gr >= 22 && gr <= 58 && br >= 15 && br <= 48 && gb <= 18 && g >= 85 && g <= 155) {
        xs.push(x);
        allYs.push(y);
      }
    }
  }
  if (xs.length < 150) return null;
  const sortedXs = [...xs].sort((a, b) => a - b);
  const x0 = sortedXs[Math.floor(xs.length * 0.02)];
  const x1 = sortedXs[Math.min(xs.length - 1, Math.floor(xs.length * 0.98))];
  // Shield hexagons have pill-coloured pixels too, so measure the height right of the hexagon.
  const ys = allYs.filter((_, i) => xs[i] >= x1 - (x1 - x0) * 0.4).sort((a, b) => a - b);
  const y0 = ys[Math.floor(ys.length * 0.02)];
  const y1 = ys[Math.min(ys.length - 1, Math.floor(ys.length * 0.98))];
  const pw = x1 - x0 + 1;
  const ph = y1 - y0 + 1;
  if (pw < 35 || ph < 18 || pw / ph < 1.3 || pw / ph > 3.5) return null;
  return {
    x0: sx0 + x0,
    y0: sy0 + y0,
    x1: sx0 + x1 + 1,
    y1: sy0 + y1 + 1,
    w: pw,
    h: ph,
  };
}

async function readBoostFromPill(srcCanvas, pill, worker) {
  // Helper to run mint-teal masked OCR on a slice of the pill
  async function ocrSlice(x0, x1, y0, y1, whitelist, psm) {
    const cw = x1 - x0;
    const ch = y1 - y0;
    if (cw < 10 || ch < 8) return "";
    const scale = 3;
    const pad = 24;
    const crop = document.createElement("canvas");
    crop.width = cw * scale + pad * 2;
    crop.height = ch * scale + pad * 2;
    const cctx = crop.getContext("2d", { willReadFrequently: true });
    cctx.fillStyle = "#ffffff";
    cctx.fillRect(0, 0, crop.width, crop.height);
    cctx.imageSmoothingEnabled = true;
    cctx.drawImage(srcCanvas, x0, y0, cw, ch, pad, pad, cw * scale, ch * scale);

    const img = cctx.getImageData(pad, pad, cw * scale, ch * scale);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      // Digits are pale mint on faded rows and bright mint on the rest. Cyan Shield rings have g close to b.
      const isMintDigit = g > r + 20 && b > r + 8 && g >= 126 && (g - b) >= 6 && (g - b) <= 45;
      if (!isMintDigit) {
        d[i] = d[i + 1] = d[i + 2] = 255;
      } else {
        let v = 255 - ((g - 126) * 255) / (166 - 126);
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        d[i] = d[i + 1] = d[i + 2] = v;
      }
      d[i + 3] = 255;
    }
    // Cut at the emptiest column between the '+' and the first digit, so neither a stray '+' nor a
    // clipped digit is read. The search starts at the digit side.
    let cut = 0;
    let leastInk = Infinity;
    for (let x = Math.min(img.width - 1, Math.round((pill.x1 - pill.h * 1.45 - x0) * scale)); x >= 0; x--) {
      let ink = 0;
      for (let y = 0; y < img.height; y++) ink += 255 - d[(y * img.width + x) * 4];
      if (ink < leastInk) {
        leastInk = ink;
        cut = x;
      }
    }
    cctx.putImageData(img, pad, pad);
    cctx.fillStyle = "#ffffff";
    cctx.fillRect(pad, pad, cut, img.height);

    await worker.setParameters({
      tessedit_pageseg_mode: psm,
      tessedit_char_whitelist: whitelist,
    });
    const res = await worker.recognize(crop);
    return (res?.data?.text || "").replace(/\s+/g, "");
  }

  // The bottom row can be cut off by the panel footer. Without most of the pill there are no whole digits.
  if ((pill.bodyW || pill.w) / pill.h > FULL_PILL_RATIO * 1.25) return { value: 0, isCertain: false };
  // The digits span about 28-74% of the pill's height. Hexagon rings can overlap the part above them.
  const y0 = Math.max(0, Math.round(pill.y0 + pill.h * 0.22));
  const y1 = Math.min(srcCanvas.height, Math.round(pill.y1 - pill.h * 0.18));
  const x0 = Math.max(0, Math.round(pill.x1 - pill.h * 1.72));

  // Pass 1: digits + '%' together (anchored by '%', prevents dropping the trailing digit)
  const x1Full = Math.min(srcCanvas.width, Math.round(pill.x1 - pill.h * 0.18));
  const fullTxt = await ocrSlice(x0, x1Full, y0, y1, "+0123456789%", "7");
  // The '+' stays in the crop only when there are two digits. Allow it, or OCR reads it as a 1.
  let m = /(\d{3,4})%/.exec(fullTxt) || /^\+(\d{2})%/.exec(fullTxt);
  const isWithPercent = Boolean(m);

  // Pass 2: digits-only slice (excluding '%') if '%' wasn't read cleanly
  if (!m) {
    const x1Digits = Math.min(srcCanvas.width, Math.round(pill.x1 - pill.h * 0.62));
    const digTxt = (await ocrSlice(x0, x1Digits, y0, y1, "+0123456789", "7")).replace(/\D+/g, "");
    m = /(\d{2,4})/.exec(digTxt);
  }

  await worker.setParameters({
    tessedit_pageseg_mode: "3",
    tessedit_char_whitelist: "",
  });

  if (!m) return { value: 0, isCertain: false };
  let val = parseInt(m[1], 10);
  if (val >= 1000 && String(val).startsWith("1")) {
    val = parseInt(String(val).slice(1), 10);
  }
  if (val > MAX_BOOST_PCT) return { value: 0, isCertain: false };
  return { value: val, isCertain: isWithPercent && !isPillCut(pill) };
}

function renderContrastTextCrop(srcCanvas, x0, y0, x1, y1, scale = 2.5) {
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 10 || ch < 6) return null;
  const pad = 20;
  const crop = document.createElement("canvas");
  crop.width = Math.round(cw * scale) + pad * 2;
  crop.height = Math.round(ch * scale) + pad * 2;
  const cctx = crop.getContext("2d", { willReadFrequently: true });
  cctx.fillStyle = "#ffffff";
  cctx.fillRect(0, 0, crop.width, crop.height);
  cctx.imageSmoothingEnabled = true;
  const sw = Math.round(cw * scale);
  const sh = Math.round(ch * scale);
  cctx.drawImage(srcCanvas, x0, y0, cw, ch, pad, pad, sw, sh);

  const img = cctx.getImageData(pad, pad, sw, sh);
  const d = img.data;
  const grays = new Float32Array(sw * sh);
  const masked = new Uint8Array(sw * sh);
  const samples = [];
  for (let i = 0, p = 0; i < grays.length; i++, p += 4) {
    const r = d[p], g = d[p + 1], b = d[p + 2];
    // Bright green, yellow and magenta debug outlines are drawn over screenshots; ignore
    // them so they do not become a dark bar through the text in the contrast crop.
    const debugOutline = (r > 45 && g > 40 && r - b > 20 && g - b > 15 && Math.abs(r - g) < 45) ||
      (r > 55 && b > 45 && r - g > 25 && b - g > 20) ||
      (g > 50 && g - r > 25 && g - b > 5);
    if (debugOutline) {
      masked[i] = 1;
      continue;
    }
    grays[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    samples.push(grays[i]);
  }
  const sampleGray = samples.length ? samples : grays;
  const lo = Math.max(26, percentile(sampleGray, 35) + 6);
  const hi = Math.max(lo + 25, percentile(sampleGray, 98));
  for (let i = 0, p = 0; i < grays.length; i++, p += 4) {
    let v = 255;
    if (!masked[i]) {
      v = 255 - ((grays[i] - lo) * 255) / (hi - lo);
      v = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    d[p] = d[p + 1] = d[p + 2] = v;
    d[p + 3] = 255;
  }
  cctx.putImageData(img, pad, pad);
  return crop;
}

async function readLevelFromCrop(srcCanvas, anchor, rowStep, worker) {
  // Crop the full 'LEVEL N' line right under '<TYPE> ARTIFACT'
  // Anchor.x0 is the first OCR letter, which can miss a letter covered by a border line.
  const x0 = Math.max(0, Math.round(anchor.x0 - rowStep * 0.2));
  const y0 = Math.max(0, Math.round(anchor.y0 + rowStep * 0.13));
  const x1 = Math.min(srcCanvas.width, Math.round(anchor.x0 + rowStep * 0.85));
  // Stop above the '<N> tons' line: even its top edge makes the single-line OCR return nothing.
  const y1 = Math.min(srcCanvas.height, Math.round(anchor.y0 + rowStep * 0.32));
  const crop = renderContrastTextCrop(srcCanvas, x0, y0, x1, y1);
  if (!crop) return 0;

  await worker.setParameters({
    tessedit_pageseg_mode: "7",
    tessedit_char_whitelist: "LEVELI0123456789 ",
  });
  const res = await worker.recognize(crop);
  await worker.setParameters({
    tessedit_pageseg_mode: "3",
    tessedit_char_whitelist: "",
  });
  const txt = (res?.data?.text || "").trim().toUpperCase();
  // Match 'LEVEL <num>' allowing Tesseract to misread '1' as 'I'/'L' or '0' as 'O' after LEVEL.
  // A thin border line can cover the first L, so allow it to be missing too.
  const afterLevel = /L?[E3][VW][E3][LI1]\s*([0-9ILO]{1,2})/i.exec(txt);
  if (afterLevel) {
    const fixed = afterLevel[1].replace(/[IL]/g, "1").replace(/O/g, "0");
    const lvl = parseInt(fixed, 10);
    if (lvl >= 1 && lvl <= 12) return lvl;
  }
  const numOnly = /\b(\d{1,2})\b/.exec(txt);
  if (numOnly) {
    const lvl = parseInt(numOnly[1], 10);
    if (lvl >= 1 && lvl <= 12) return lvl;
  }
  // Fallback: strip 'LEVEL' prefix and map remaining I/L/O
  const tail = txt.replace(/^.*?L[E3][VW][E3][LI1]\s*/, "").replace(/[^0-9ILO]/g, "");
  if (tail && /\d/.test(tail)) {
    const lvl = parseInt(tail.replace(/[IL]/g, "1").replace(/O/g, "0"), 10);
    if (lvl >= 1 && lvl <= 12) return lvl;
  }
  return 0;
}

async function readTonsFromCrop(srcCanvas, anchor, rowStep, worker) {
  // Crop the '<N> tons' line below the level so its weight can still settle the level when
  // full-page OCR joins it to a hexagon or a debug outline.
  const x0 = Math.max(0, Math.round(anchor.x0 - rowStep * 0.2));
  const y0 = Math.max(0, Math.round(anchor.y0 + rowStep * 0.3));
  const x1 = Math.min(srcCanvas.width, Math.round(anchor.x0 + rowStep * 0.95));
  const y1 = Math.min(srcCanvas.height, Math.round(anchor.y0 + rowStep * 0.6));
  const crop = renderContrastTextCrop(srcCanvas, x0, y0, x1, y1);
  if (!crop) return 0;

  await worker.setParameters({
    tessedit_pageseg_mode: "7",
    tessedit_char_whitelist: "0123456789tonsTSO ",
  });
  const res = await worker.recognize(crop);
  await worker.setParameters({
    tessedit_pageseg_mode: "3",
    tessedit_char_whitelist: "",
  });
  const txt = (res?.data?.text || "").trim();
  const m = /\b([0-9O]{1,3})\s*tons?\b/i.exec(txt);
  if (!m) return 0;
  return parseInt(m[1].replace(/O/gi, "0"), 10);
}

function rgbToHueDeg(r, g, b) {
  const rf = r / 255, gf = g / 255, bf = b / 255;
  const max = Math.max(rf, gf, bf);
  const min = Math.min(rf, gf, bf);
  const d = max - min;
  if (max === 0 || d === 0) return { h: 0, s: 0, v: max };
  let h;
  if (max === rf) h = ((gf - bf) / d) % 6;
  else if (max === gf) h = (bf - rf) / d + 2;
  else h = (rf - gf) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s: d / max, v: max };
}

function classifyHexagonArtifactType(ctx, imgW, imgH, x0, y0, x1, y1) {
  const rx0 = Math.max(0, Math.min(imgW - 1, Math.round(x0)));
  const ry0 = Math.max(0, Math.min(imgH - 1, Math.round(y0)));
  const rx1 = Math.max(rx0 + 1, Math.min(imgW, Math.round(x1)));
  const ry1 = Math.max(ry0 + 1, Math.min(imgH, Math.round(y1)));
  const w = rx1 - rx0;
  const h = ry1 - ry0;
  if (w < 10 || h < 10) return null;

  const data = ctx.getImageData(rx0, ry0, w, h).data;
  let sinSum = 0, cosSum = 0, count = 0;
  for (let i = 0; i < data.length; i += 4) {
    const { h: hue, s, v } = rgbToHueDeg(data[i], data[i + 1], data[i + 2]);
    // Pale pink Weapon orbs are the least saturated.
    if (s >= 0.24 && v >= 0.47) {
      const rad = (hue * Math.PI) / 180;
      sinSum += Math.sin(rad);
      cosSum += Math.cos(rad);
      count++;
    }
  }
  if (count < Math.min(80, Math.max(22, w * h * 0.025))) return null;
  let meanDeg = (Math.atan2(sinSum / count, cosSum / count) * 180) / Math.PI;
  if (meanDeg < 0) meanDeg += 360;

  // Orange Drone hexagons average 39-42 degrees and yellow Transport hexagons 56-59.
  if (meanDeg >= 18 && meanDeg < 48) return "Drone";
  if (meanDeg >= 48 && meanDeg < 70) return "Transport";
  if (meanDeg >= 70 && meanDeg < 145) return "Combat";
  if (meanDeg >= 145 && meanDeg < 225) return "Shield";
  if (meanDeg >= 225 && meanDeg < 310) return "Miner";
  return "Weapon";
}

function findStorageBoostPills(ctx, imgW, imgH) {
  // Find the '+ NNN%' pills at the top of Storage Station cards by their dark green fill, about
  // (45, 87, 76). Ships, level rings, and buttons can share the pill's mint outline but not its fill.
  // (Works even when the bottom of a scrolled row is clipped behind Deposited Hydrogen!)
  const data = ctx.getImageData(0, 0, imgW, imgH).data;
  const mask = new Uint8Array(imgW * imgH);
  for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    if (g >= r + 22 && g > b && g < 145) mask[i] = 1;
  }

  const visited = new Uint8Array(imgW * imgH);
  const fills = [];
  const pills = [];
  const stack = [];
  // The game UI can occupy a small part of the image, especially after clipboard scaling.
  const minDim = Math.min(imgW, imgH);
  /** Is there a mint border along most of the width, within a few rows below `top`? */
  const hasMintRow = (left, right, top, border) => {
    for (let y = top; y < Math.min(imgH, top + border + 1); y++) {
      let mint = 0;
      for (let x = left; x <= right; x++) {
        const p = (y * imgW + x) * 4;
        if (data[p + 1] >= 145 && data[p + 2] >= 115 && data[p + 1] >= data[p] + 15) mint++;
      }
      if (mint >= (right - left + 1) * 0.6) return true;
    }
    return false;
  };
  const minW = 24;
  const maxW = Math.max(200, Math.round(minDim * 0.30));
  const minH = 9;
  const maxH = Math.max(90, Math.round(minDim * 0.12));

  for (let y = 0; y < imgH; y++) {
    for (let x = 0; x < imgW; x++) {
      const start = y * imgW + x;
      if (!mask[start] || visited[start]) continue;
      visited[start] = 1;
      stack.push(start);
      let minX = x, maxX = x, minY = y, maxY = y, area = 0;

      while (stack.length) {
        const cur = stack.pop();
        const cx = cur % imgW;
        const cy = (cur - cx) / imgW;
        area++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        if (cx > 0 && mask[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; stack.push(cur - 1); }
        if (cx + 1 < imgW && mask[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; stack.push(cur + 1); }
        if (cy > 0 && mask[cur - imgW] && !visited[cur - imgW]) { visited[cur - imgW] = 1; stack.push(cur - imgW); }
        if (cy + 1 < imgH && mask[cur + imgW] && !visited[cur + imgW]) { visited[cur + imgW] = 1; stack.push(cur + imgW); }
      }

      const fillW = maxX - minX + 1;
      const fillH = maxY - minY + 1;
      if (fillW < minW || fillW > maxW || fillH < 3 || fillH > maxH) continue;
      const part = { minX, maxX, minY, maxY, area, boxArea: fillW * fillH };
      // The outline of a selected card crosses its pill and cuts the fill in two. Parts come top down.
      const upper = fills.find((other) => Math.abs(other.minX - minX) <= 2 && Math.abs(other.maxX - maxX) <= 2 &&
        minY > other.maxY && minY - other.maxY <= 2 + fillW * 0.03);
      if (!upper) fills.push(part);
      else Object.assign(upper, { maxY, area: upper.area + area, boxArea: upper.boxArea + part.boxArea });
    }
  }

  for (const { minX, maxX, minY, maxY, area, boxArea } of fills) {
    const fillW = maxX - minX + 1;
    const fillH = maxY - minY + 1;
    const ratio = fillW / fillH;
    // The text leaves 71-83% of a pill's box filled. Scaled map lines reach at most 65%.
    if (fillH < minH || ratio < 1.6 || ratio > 4.2 || area < boxArea * 0.68) continue;
    // Include the mint border. Part of a low pill is covered. If its bottom border shows, the panel
    // header covers the top. Otherwise a mouse pointer or the like covers the bottom.
    const border = Math.round(1.5 + fillW * 0.025);
    const fullH = Math.max(fillH, Math.round(fillW * 0.44));
    const isLow = fillH < fullH * 0.88;
    const isTopCut = isLow && hasMintRow(minX, maxX, maxY + 1, border);
    const x0 = Math.max(0, minX - border);
    const x1 = Math.min(imgW, maxX + 1 + border);
    const y0 = isTopCut ? minY : Math.max(0, minY - border);
    const y1 = Math.min(imgH, (isTopCut ? maxY + 1 : minY + fullH) + border);
    const h = isLow ? Math.min(y1 - y0, fillH + border * 2) : y1 - y0;
    pills.push({ x0, y0, x1, y1, w: x1 - x0, h, cx: (x0 + x1) / 2, isTopCut });
  }

  pills.sort((a, b) => Math.round(a.y0 / 40) - Math.round(b.y0 / 40) || a.x0 - b.x0);
  return pills;
}

// Card geometry below the boost pill, in pill widths. Cards with a research timer are more compact.
// So are Carried Artifacts, which are about 0.7x the size of the stored cards above them. `contentBottom` is where the level square starts.
const STORED_CARD = { ringCenter: 0.94, ringRadius: 0.3, ringBottom: 1.28, contentBottom: 1.7 };
const TIMED_CARD = { ringCenter: 0.61, ringRadius: 0.31, ringBottom: 1.02, contentBottom: 1.9 };
const CARRIED_CARD = { ringCenter: 0.68, ringRadius: 0.28, ringBottom: 1.04, contentBottom: 1.35 };
const FULL_PILL_RATIO = 2.05;
// Columns of cards repeat every 1.57 (small PC panels) to 1.64 pill widths.
const CARD_PITCH = 1.6;

/** A pill cut off at the top or bottom is wider for its height than a whole one. */
function isPillCut(pill) {
  return (pill.bodyW || pill.w) / pill.h > FULL_PILL_RATIO * 1.12;
}

/**
 * How far below the pill the card stays visible, in pill widths. The strip left of the hexagon is
 * plain card background, so the first brightness step in it is the card's end, whatever covers it,
 * or the top of the level square.
 */
function visibleCardHeight(ctx, imgW, imgH, pill) {
  const x0 = Math.max(0, Math.round(pill.x0 - pill.w * 0.17));
  const x1 = Math.min(imgW, Math.round(pill.x0 - pill.w * 0.06));
  // The card starts behind the pill, so a cover that begins right at the pill's edge shows a step too.
  const y0 = pill.y1 - Math.max(4, Math.round(pill.h * 0.2));
  const height = Math.min(imgH, Math.ceil(pill.y1 + pill.w * 2.4)) - y0;
  if (x1 - x0 < 2 || height < 8) return 0;
  const w = x1 - x0;
  const gray = rgbaToGray(ctx.getImageData(x0, y0, w, height).data, w, height);
  const rows = Array.from({ length: height }, (_, y) => median(gray.subarray(y * w, (y + 1) * w)));
  const mean = (from, to) => rows.slice(from, to).reduce((sum, v) => sum + v, 0) / (Math.min(to, height) - from);
  for (let y = 3; y + 2 < height; y++) {
    const above = mean(y - 3, y);
    // JPEG noise next to the pill gives short bumps, so the step has to last.
    if (Math.abs(mean(y, y + 3) - above) >= 5 && (y + 3 >= height || Math.abs(mean(y + 3, y + 6) - above) >= 4)) return (y0 + y - pill.y1) / pill.w;
  }
  return (y0 + height - pill.y1) / pill.w;
}

function hasTimedCardLayout(ctx, imgW, imgH, pill) {
  // Only a timer card has the bright top orb of its ring this close to the pill.
  const half = Math.max(3, Math.round(pill.w * 0.1));
  const x0 = Math.max(0, Math.round(pill.cx) - half);
  const y0 = Math.round(pill.y1 + pill.w * (TIMED_CARD.ringCenter - 0.31)) - half;
  const w = Math.min(imgW, Math.round(pill.cx) + half + 1) - x0;
  const h = Math.min(imgH, y0 + half * 2 + 1) - y0;
  if (w < 4 || h < 4) return false;
  const value = rgbaToValue(ctx.getImageData(x0, y0, w, h).data, w, h);
  return value.filter((v) => v >= 200).length >= w * h * 0.12;
}

/**
 * Infer level 9, 10 or 11 from which of the ring's eight orbs are giant. Used when the level square
 * is hidden. Any other pattern gives 0, because lower levels and level 12 look different.
 */
function inferHighLevelFromHexRing(ctx, imgW, imgH, pill, layout) {
  const x0 = Math.max(0, Math.floor(pill.cx - pill.w * 0.5));
  const y0 = Math.max(0, pill.y1);
  const w = Math.min(imgW, Math.ceil(pill.cx + pill.w * 0.5)) - x0;
  const h = Math.min(imgH, Math.ceil(pill.y1 + pill.w * 1.6)) - y0;
  if (w < 10 || h < 10) return 0;
  const value = rgbaToValue(ctx.getImageData(x0, y0, w, h).data, w, h);
  const valueAt = (x, y) => {
    const px = Math.round(x) - x0;
    const py = Math.round(y) - y0;
    return px < 0 || py < 0 || px >= w || py >= h ? 0 : value[py * w + px];
  };
  const orbs = Array.from({ length: 8 }, (_, i) => ({
    dx: Math.sin((i * Math.PI) / 4),
    dy: -Math.cos((i * Math.PI) / 4),
  }));
  const radius = pill.w * layout.ringRadius;

  // Center on the ring itself: the pill's edge can be a pixel or two off.
  let cx = pill.cx;
  let cy = 0;
  let best = -1;
  for (let step = 0; step < 17 * 5; step++) {
    const x = pill.cx + pill.w * (((step % 5) - 2) / 50);
    const y = pill.y1 + pill.w * (layout.ringCenter + (Math.floor(step / 5) - 8) / 100);
    let sum = 0;
    for (const { dx, dy } of orbs) {
      const ox = x + dx * radius;
      const oy = y + dy * radius;
      sum += valueAt(ox, oy) + valueAt(ox - 1, oy) + valueAt(ox + 1, oy) + valueAt(ox, oy - 1) + valueAt(ox, oy + 1);
    }
    if (sum > best) {
      best = sum;
      cx = x;
      cy = y;
    }
  }

  // Just outside a small orb is dark. The same spot on a giant orb is its bright rim.
  const inner = radius * 0.274;
  const outer = radius * 0.371;
  const reach = Math.ceil(outer);
  const rims = orbs.map(({ dx, dy }) => {
    let sum = 0;
    let count = 0;
    for (let y = -reach; y <= reach; y++) {
      for (let x = -reach; x <= reach; x++) {
        const r = Math.hypot(x, y);
        if (r < inner || r > outer || x * dx + y * dy < r * 0.3) continue;
        sum += valueAt(cx + dx * radius + x, cy + dy * radius + y);
        count++;
      }
    }
    return sum / Math.max(1, count);
  });
  // The orbs at 1:30, 3:00, 9:00 and 10:30 are small on levels 9, 10 and 11.
  const small = (rims[1] + rims[2] + rims[6] + rims[7]) / 4;
  if (small < 25) return 0;
  const [top, lowerRight, bottom, lowerLeft] = [rims[0], rims[3], rims[4], rims[5]].map((rim) => rim / small);
  const isGiant = (rim) => rim >= 1.4;
  if (isGiant(top) && isGiant(lowerRight) && isGiant(lowerLeft) && bottom < Math.min(top, lowerRight, lowerLeft) * 0.9) return 11;
  // A giant bottom orb lights up the small ones next to it, so compare those with it.
  if (!isGiant(bottom) || bottom < Math.max(lowerRight, lowerLeft) * 1.1) return 0;
  if (isGiant(top)) return 10;
  return top <= 1.2 ? 9 : 0;
}

/** Shipment rows draw the same hexagon up and to the left of their pill, covering its left end. */
function inferShipmentRingLevel(ctx, imgW, imgH, pill, pillW) {
  const layout = { ringCenter: 0.95, ringRadius: 0.31 };
  const hexagon = {
    cx: pill.x1 - pillW * 0.885,
    // The bottom edge is steadier: selected rows and hexagons blur the top one. A whole pill is 0.46 widths high.
    y1: Math.round(pill.y1 - pillW * (0.66 + layout.ringCenter)),
    w: pillW,
  };
  return inferHighLevelFromHexRing(ctx, imgW, imgH, hexagon, layout);
}

async function readStorageCardLevelFromPill(srcCanvas, ctx, pill, pills, worker) {
  // Search bottom-left of card for the solid bright mint-green level square
  const sx0 = Math.max(0, Math.round(pill.x0 - pill.w * 0.25));
  const sx1 = Math.min(srcCanvas.width, Math.round(pill.x0 + pill.w * 0.30));
  const sy0 = Math.max(0, Math.round(pill.y1 + pill.w * 1.65));
  // Stop above the next row, whose pill has the same color.
  const below = pills.filter((other) => other.y0 > pill.y1 && Math.abs(other.cx - pill.cx) < pill.w * 0.3);
  const sy1 = Math.min(srcCanvas.height, Math.round(pill.y1 + pill.w * 2.08), ...below.map((other) => other.y0 - 2));
  const sw = sx1 - sx0;
  const sh = sy1 - sy0;
  if (sw < 14 || sh < 14) return 0;

  const data = ctx.getImageData(sx0, sy0, sw, sh).data;
  let minX = sw, minY = sh, maxX = -1, maxY = -1, count = 0;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const p = (y * sw + x) * 4;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      if (g >= 185 && b >= 145 && r >= 120 && g >= r + 15) {
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const minSide = Math.max(8, Math.round(pill.w * 0.12));
  if (count < minSide * minSide * 0.65 || bw < minSide || bh < minSide ||
      bw > pill.w * 0.32 || bh > pill.w * 0.32 || bw / bh < 0.8 || bw / bh > 1.25) return 0;

  const bx0 = sx0 + minX + 2;
  const by0 = sy0 + minY + 2;
  const bx1 = sx0 + maxX - 1;
  const by1 = sy0 + maxY - 1;
  const cw = bx1 - bx0;
  const ch = by1 - by0;
  if (cw < 6 || ch < 6) return 0;

  // Digits about 56 px tall in single-line mode. Smaller, or in word mode, "11" often reads as nothing.
  const scale = 100 / ch;
  const pad = 24;
  const crop = document.createElement("canvas");
  const w = Math.round(cw * scale);
  const h = Math.round(ch * scale);
  crop.width = w + pad * 2;
  crop.height = h + pad * 2;
  const cctx = crop.getContext("2d", { willReadFrequently: true });
  cctx.fillStyle = "#ffffff";
  cctx.fillRect(0, 0, crop.width, crop.height);
  cctx.imageSmoothingEnabled = true;
  cctx.drawImage(srcCanvas, bx0, by0, cw, ch, pad, pad, w, h);

  const img = cctx.getImageData(pad, pad, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    let v = ((g - 60) * 255) / (175 - 60);
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  cctx.putImageData(img, pad, pad);

  // Line mode sometimes finds no text around a single digit. Word mode then does.
  let txt = "";
  for (const mode of ["7", "8"]) {
    await worker.setParameters({
      tessedit_pageseg_mode: mode,
      tessedit_char_whitelist: "0123456789",
    });
    const res = await worker.recognize(crop);
    txt = (res?.data?.text || "").replace(/\D+/g, "");
    if (txt) break;
  }
  await worker.setParameters({
    tessedit_pageseg_mode: "3",
    tessedit_char_whitelist: "",
  });
  if (!txt) return 0;
  const lvl = parseInt(txt, 10);
  if (lvl === 1) {
    // Reject a "1" left over from "10", "11" or "12": its ink is too wide for one digit.
    let first = w;
    let last = 0;
    for (let i = 0; i < w * h; i++) {
      const y = Math.floor(i / w);
      if (d[i * 4] >= 150 || y < h * 0.2 || y > h * 0.8) continue;
      first = Math.min(first, i % w);
      last = Math.max(last, i % w);
    }
    if (last - first > w * 0.32) return 0;
  }
  return lvl >= 1 && lvl <= 12 ? lvl : 0;
}

async function readStorageCardBoostFromPill(srcCanvas, pill, worker) {
  // A pill scrolled halfway under the panel header shows only the bottom of its digits.
  if (pill.isTopCut && pill.w / pill.h > FULL_PILL_RATIO * 1.25) return 0;
  // Small text can fail to read in one crop and succeed in a slightly different one.
  return (await readStorageCardBoostCrop(srcCanvas, pill, worker, 0.08, 3)) ||
    (await readStorageCardBoostCrop(srcCanvas, pill, worker, 0.11, 5));
}

async function readStorageCardBoostCrop(srcCanvas, pill, worker, leftTrim, scale) {
  // Trim inside the mint border of the '+ 358%' pill
  const x0 = Math.max(0, Math.round(pill.x0 + pill.w * leftTrim));
  const x1 = Math.min(srcCanvas.width, Math.round(pill.x1 - pill.w * 0.06));
  const fullH = isPillCut(pill) ? pill.w / FULL_PILL_RATIO : pill.h;
  const y0 = Math.max(0, Math.round(Math.max(pill.y0, pill.y1 - fullH + fullH * 0.16)));
  const y1 = Math.min(srcCanvas.height, Math.round(pill.y1 - pill.h * 0.16));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 16 || ch < 10) return 0;

  const pad = 24;
  const crop = document.createElement("canvas");
  crop.width = cw * scale + pad * 2;
  crop.height = ch * scale + pad * 2;
  const cctx = crop.getContext("2d", { willReadFrequently: true });
  cctx.fillStyle = "#ffffff";
  cctx.fillRect(0, 0, crop.width, crop.height);
  cctx.imageSmoothingEnabled = true;
  cctx.drawImage(srcCanvas, x0, y0, cw, ch, pad, pad, cw * scale, ch * scale);

  const img = cctx.getImageData(pad, pad, cw * scale, ch * scale);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    let v = 255 - ((g - 85) * 255) / (185 - 85);
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  cctx.putImageData(img, pad, pad);

  await worker.setParameters({
    tessedit_pageseg_mode: "7",
    tessedit_char_whitelist: "+0123456789%",
  });
  const res = await worker.recognize(crop);
  await worker.setParameters({
    tessedit_pageseg_mode: "3",
    tessedit_char_whitelist: "",
  });
  const txt = (res?.data?.text || "").replace(/\s+/g, "");
  const m = /(\d{2,4})%/.exec(txt) || /(\d{2,4})/.exec(txt);
  if (!m) return 0;
  let val = parseInt(m[1], 10);
  if (val >= 1000 && String(val).startsWith("1")) {
    val = parseInt(String(val).slice(1), 10);
  }
  return val <= MAX_BOOST_PCT ? val : 0;
}

/** Number cards by grid position, so another screenshot of the same grid can be lined up with it. */
function assignGridPositions(cards) {
  if (!cards.length) return;
  const cardW = median(cards.map((card) => card.pill.w));
  const left = Math.min(...cards.map((card) => card.pill.cx));
  // Rows repeat every 2.66 (storage) or 3.06 (container).
  for (const card of cards) card.col = Math.round((card.pill.cx - left) / (cardW * CARD_PITCH));
  let row = 0;
  let previous = null;
  for (const card of [...cards].sort((a, b) => a.pill.y1 - b.pill.y1)) {
    if (previous !== null && card.pill.y1 - previous > cardW * 0.8) {
      row += Math.max(1, Math.round((card.pill.y1 - previous) / (cardW * 2.86)));
    }
    card.row = row;
    previous = card.pill.y1;
  }
  cards.sort((a, b) => a.row - b.row || a.col - b.col);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function parseStorageStation(srcCanvas, ctx, templates, worker, includeDebug, filename, words) {
  // Anchor on every mint-bordered '+ NNN%' boost pill (catches both full rows and partially-scrolled bottom rows!)
  const { width: imgW, height: imgH } = srcCanvas;
  const pills = findStorageBoostPills(ctx, imgW, imgH);
  const cards = [];
  const untyped = [];
  const widestPill = Math.max(0, ...pills.map((pill) => pill.w));

  for (const pill of pills) {
    // 1. Read level from bottom-left mint square. If it is there, nothing covers the card above it.
    const squareLevel = await readStorageCardLevelFromPill(srcCanvas, ctx, pill, pills, worker);
    const visible = squareLevel ? STORED_CARD.contentBottom : visibleCardHeight(ctx, imgW, imgH, pill);
    const isCarried = pill.w < widestPill * 0.85;
    const layout = isCarried ? CARRIED_CARD : hasTimedCardLayout(ctx, imgW, imgH, pill) ? TIMED_CARD : STORED_CARD;

    // 2. Classify artifact type from the part of the glowing hexagon that is visible below the pill.
    // Without the top of the ring, the color could come from whatever covers the card.
    const hy0 = pill.y1 + pill.w * 0.38;
    const hy1 = pill.y1 + pill.w * Math.min(1.42, visible - 0.02);
    const artType = visible >= layout.ringCenter - 0.18
      ? classifyHexagonArtifactType(ctx, imgW, imgH, pill.cx - pill.w * 0.50, hy0, pill.cx + pill.w * 0.50, hy1)
      : null;
    if (!artType) {
      untyped.push({ pill });
      continue;
    }

    // 3. Read boost % directly from inside the pill
    const boostPct = await readStorageCardBoostFromPill(srcCanvas, pill, worker);

    // 4. Infer the level from the orb ring if only the square is hidden
    // The outline of a small pill sometimes counts as part of it. All cards of a section have the same size,
    // so if the ring does not fit the pill's own width, try the narrowest one.
    const narrowest = Math.min(...pills.map((other) => other.w).filter((w) => w >= pill.w * 0.88));
    let ringLevel = 0;
    for (const w of [pill.w, narrowest]) {
      if (ringLevel || (visible * pill.w) / w < layout.ringBottom) continue;
      ringLevel = inferHighLevelFromHexRing(ctx, imgW, imgH, { ...pill, w }, layout);
    }
    // A lone "1" next to a ring with giant orbs is a "10" or "11" that lost a digit.
    const level = squareLevel === 1 && ringLevel >= 10 ? ringLevel : squareLevel || ringLevel;
    // Small map markers can resemble a pill and even have a nearby glow.
    if (!boostPct && !squareLevel && (pill.w < 48 || !level)) {
      untyped.push({ pill });
      continue;
    }

    // 5. Check upper-right corner of card for Light or Dark QS tech badge
    const isTimed = layout === TIMED_CARD;
    const qx0 = pill.x1 - pill.w * 0.34;
    const qx1 = pill.x1 + pill.w * 0.25;
    const qy0 = pill.y1 - (isTimed ? pill.w * 0.16 : pill.h * 0.08);
    const qy1 = pill.y1 + pill.w * (isTimed ? 0.38 : 0.58);
    const badge = readQsBadge(ctx, imgW, imgH, [qx0, qy0, qx1, qy1], templates, artType);

    const uncertain = [];
    if (visible < layout.ringCenter - 0.06) uncertain.push("type");
    if (!squareLevel || (ringLevel && ringLevel !== squareLevel)) uncertain.push("level");
    if (!boostPct || isPillCut(pill)) uncertain.push("boost");
    if (badge.uncertain) uncertain.push("qs");

    cards.push({
      pill,
      isCarried,
      artifact: {
        type: artType,
        level,
        boost_pct: boostPct,
        qs_polarity: badge.polarity,
        qs_tech: badge.tech,
        qs_match_score: badge.score,
        uncertain,
        clipped: isPillCut(pill) || (!squareLevel && visible < layout.contentBottom),
        carried: isCarried,
        rowBbox: storedCardBbox(pill, imgW, imgH),
        qsBadgeBbox: badge.bbox,
      },
    });
  }

  const stored = cards.filter((card) => !card.isCarried);
  const carried = cards.filter((card) => card.isCarried);
  const hidden = await findHiddenCards(srcCanvas, stored, untyped, worker);
  const grid = [...stored, ...hidden];
  assignGridPositions(grid);
  assignGridPositions(carried);
  const detections = [...grid, ...carried].filter((card) => card.artifact)
    .map(({ artifact, row, col }) => ({ ...artifact, row, col }));
  const { station, total } = await readStationHeader(srcCanvas, words, grid.map((card) => card.pill), worker);
  // Only the panel of the Storage Station is known well enough to measure its scrollbar.
  const scroll = station?.key === "storage-station" ? readStorageScroll(ctx, imgW, imgH, grid, total) : null;

  return buildScanResult(srcCanvas, filename, includeDebug, {
    planet: station ? station.name : "Artifact cards (title not visible)",
    locationKey: station ? station.key : null,
    total,
    scroll,
    artifacts: detections,
    hiddenCards: grid.filter((card) => !card.artifact)
      .map(({ boost, pill, row, col }) => ({ boost_pct: boost, row, col, rowBbox: storedCardBbox(pill, imgW, imgH) })),
  });
}

function storedCardBbox(pill, imgW, imgH) {
  return [
    Math.max(0, Math.round(pill.x0 - pill.w * 0.22)),
    Math.max(0, Math.round(pill.y0 - 4)),
    Math.min(imgW, Math.round(pill.x1 + pill.w * 0.22)),
    Math.min(imgH, Math.round(pill.y1 + pill.w * 2.25)),
  ];
}

/** Cards that show a boost pill but too little of the hexagon to tell the artifact type. */
async function findHiddenCards(srcCanvas, cards, untyped, worker) {
  const cardW = cards.length ? median(cards.map((card) => card.pill.w)) : 0;
  const hidden = [];
  for (const { pill } of untyped) {
    const ratio = pill.w / pill.h;
    if (ratio < FULL_PILL_RATIO * 0.9 || pill.w < 40) continue;
    if (cardW) {
      const column = (pill.cx - cards[0].pill.cx) / (cardW * CARD_PITCH);
      if (Math.abs(pill.w - cardW) > cardW * 0.12 || Math.abs(column) > 3.3 ||
          Math.abs(column - Math.round(column)) > 0.15) continue;
    }
    const boost = await readStorageCardBoostFromPill(srcCanvas, pill, worker);
    if (boost) hidden.push({ pill, boost });
  }
  return hidden;
}

function readQsBadge(ctx, imgW, imgH, [x0, y0, x1, y1], templates, artType) {
  const found = tightenBadgeBox(ctx, imgW, imgH, x0, y0, x1, y1);
  if (!found) return { polarity: null, tech: null, score: null, bbox: null, uncertain: false };
  const match = matchQsTech(found.gray, found.w, found.h, found.polarity, templates, artType);
  return {
    polarity: found.polarity,
    tech: match.name || "Unknown",
    score: Number(match.score.toFixed(3)),
    bbox: found.bbox,
    uncertain: match.score < QS_CERTAIN_SCORE || !match.isPossible,
  };
}

/**
 * Assemble the scan result shared by every screen type.
 *  - planet: label for people. It may describe the screen when no title was read.
 *  - locationRead / locationKey: whether the title or planet name was read well enough to tell places apart,
 *    and an id for that place (null when it was not). Only equal keys mean the same place.
 *  - total: {used, capacity, unit: "count" | "tons"} from the header, or null.
 *  - scroll: {firstRow, rowCount} when the scrollbar shows for certain where the list is: the place in the whole
 *    list of the artifacts with row 0, and the number of rows it has. Otherwise null.
 *  - artifacts: each has row (and col for cards) counted from the first visible one, `uncertain`
 *    (any of "type", "level", "boost", "qs" that were guessed or partly hidden), and `clipped`.
 *    Storage cards also have `carried`: whether the card is in the Carried Artifacts section, which
 *    numbers its own rows and does not count toward the total.
 *  - hiddenCards: cards whose type is covered, so they are not in artifacts.
 */
function buildScanResult(srcCanvas, filename, includeDebug, { planet, locationKey, total, scroll = null, artifacts, hiddenCards = [] }) {
  return {
    filename,
    width: srcCanvas.width,
    height: srcCanvas.height,
    planet,
    locationRead: locationKey !== null,
    locationKey,
    total: checkTotal(total, artifacts),
    scroll,
    count: artifacts.length,
    artifacts,
    hiddenCards,
    debugImage: includeDebug ? renderDebugOverlay(srcCanvas, artifacts) : null,
  };
}

/** Identify a file by its content. Null where the browser has no SubtleCrypto, as on plain HTTP. */
async function hashFile(file) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function scanScreenshotFile(file, templates, options = {}) {
  const [result, fileHash] = await Promise.all([scanImage(file, templates, options), hashFile(file)]);
  return { ...result, fileHash };
}

async function scanImage(file, templates, { includeDebug = true, onProgress } = {}) {
  const bitmap = await createImageBitmap(file);
  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = bitmap.width;
  srcCanvas.height = bitmap.height;
  const ctx = srcCanvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  const ocrCanvas = buildPreprocessedOcrCanvas(srcCanvas);
  const worker = await getOcrWorker(onProgress);
  const ocrResult = await worker.recognize(ocrCanvas);
  let boxes = extractOcrBoxes(ocrResult);
  let words = extractWords(ocrResult);

  // Artifact Container and Artifact Storage Station share the stored-card layout.
  const fullUpper = boxes.map((b) => b.text.toUpperCase()).join(" ");
  // A planet can be named after a station, so check for the Shipments header first.
  const isShipments = fullUpper.includes("DESTINATION") && words.some((w) => w.text === "SHIPMENTS");
  const isArtifactContainer = !isShipments && /\bARTIFACT\s*CONTAINER\b/.test(fullUpper);
  const isResearchStation = !isShipments && fullUpper.includes("RESEARCH") && fullUpper.includes("STATION");
  const isStorageStation = !isShipments && ((fullUpper.includes("STORAGE") && fullUpper.includes("STATION")) ||
    /STORED\s*ARTIFACTS/.test(fullUpper));
  if (isArtifactContainer || (isStorageStation && !isResearchStation)) {
    return parseStorageStation(srcCanvas, ctx, templates, worker, includeDebug, file.name, words);
  }

  let anchors = findShipmentAnchors(boxes, true);

  if (!anchors.length) {
    // Geometric fallback: if header OCR missed STORAGE STATION, check for Storage Station mint-bordered pills
    if (!isResearchStation && findStorageBoostPills(ctx, srcCanvas.width, srcCanvas.height).length > 0) {
      return parseStorageStation(srcCanvas, ctx, templates, worker, includeDebug, file.name, words);
    }
  }

  // A debug-annotated screenshot carries box labels like "Weapon L11 +358%". Full-page OCR can
  // still miss a row whose first letter is under a debug border, so try sparse text there too.
  const hasDebugOverlay = boxes.some((b) => /L\d{1,2}\s*\+\d{1,3}\s*%/i.test(b.text));
  const hasTypeAnchor = anchors.some(({ box }) => ARTIFACT_TYPE_RE.test(box.text));
  if ((!hasTypeAnchor || hasDebugOverlay) && !isResearchStation) {
    // Sparse text mode reads stacked labels without joining them to nearby map graphics.
    const scale = Math.max(1, Math.min(2, 3200 / Math.max(ocrCanvas.width, ocrCanvas.height)));
    const scaled = document.createElement("canvas");
    scaled.width = Math.ceil(ocrCanvas.width * scale);
    scaled.height = Math.ceil(ocrCanvas.height * scale);
    scaled.getContext("2d").drawImage(ocrCanvas, 0, 0, ocrCanvas.width * scale, ocrCanvas.height * scale);
    await worker.setParameters({ tessedit_pageseg_mode: "11" });
    try {
      const sparseResult = await worker.recognize(scaled);
      const sparseBoxes = extractOcrBoxes(sparseResult, scale);
      if (!findShipmentsHeader(words)) words = extractWords(sparseResult, scale);
      const sparseAnchors = findShipmentAnchors(sparseBoxes, true);
      if (sparseAnchors.length && (sparseAnchors.length > anchors.length ||
        (!hasTypeAnchor && sparseAnchors.length === anchors.length))) {
        boxes = sparseBoxes;
        anchors = sparseAnchors;
      }
    } finally {
      await worker.setParameters({ tessedit_pageseg_mode: "3" });
    }
  }

  const { label, key, total } = await readShipmentsHeader(srcCanvas, ctx, words, worker);
  if (!anchors.length) {
    const isResearchTitle = isResearchStation && findPhrases(words, ["RESEARCH", "STATION"]).length > 0;
    return buildScanResult(srcCanvas, file.name, includeDebug, {
      planet: label || (isResearchTitle ? "Research Station" : null),
      locationKey: key || (isResearchTitle && !label ? "research-station" : null),
      total,
      artifacts: [],
    });
  }

  // Rows are 0.62 title widths apart, or 1.29x as far as the word ARTIFACT is wide. OCR box heights vary too
  // much to measure by.
  const panel = findShipmentsHeader(words);
  const estimates = anchors.map(({ box, splitRowStep }) => {
    const word = box.words.find((w) => /^ARTIFACT$/i.test(w.text));
    return splitRowStep || (word ? (word.x1 - word.x0) * 1.29 : box.h * 5.2);
  });
  let rowStep = panel ? panel.unit * 0.62 : median(estimates);
  // Measure the real spacing, ignoring rows OCR missed and the gap above the transport's own shipments.
  const diffs = anchors.slice(1)
    .map(({ box }, i) => box.y0 - anchors[i].box.y0)
    .filter((diff) => diff <= rowStep * 1.5);
  if (diffs.length) rowStep = median(diffs);

  const pillW = panel ? panel.unit * 0.508 : rowStep * 0.82;
  const detections = [];
  const pillBoxes = [];

  for (const { box: anchor, type: artType } of anchors) {
    const rowTop = Math.round(anchor.y0 - rowStep * 0.15);
    const rowBot = Math.round(anchor.y0 + rowStep * 0.90);

    // 2. Level (check main OCR lines first, then 3x upscaled high-contrast crop fallback)
    let level = 0;
    const anchorLvl = LEVEL_RE.exec(anchor.text);
    if (anchorLvl) {
      level = parseInt(anchorLvl[1], 10);
    } else {
      const lvlCands = boxes
        .filter(
          (b) =>
            !b.isWord &&
            b.y0 >= anchor.y0 &&
            b.y0 <= anchor.y1 + anchor.h * 2.0 &&
            Math.abs(b.x0 - anchor.x0) <= anchor.w * 0.6
        )
        .sort((a, b) => a.y0 - b.y0);
      for (const b of lvlCands) {
        const m = LEVEL_RE.exec(b.text);
        if (m) {
          level = parseInt(m[1], 10);
          break;
        }
      }
    }
    if (level === 0) {
      level = await readLevelFromCrop(srcCanvas, anchor, rowStep, worker);
    }
    // Multi-factor level verification: cross-check OCR level against '<N> tons' weight (unique for 10/12 levels)
    let tons = 0;
    const tonsCands = boxes
      .filter((b) => !b.isWord && TONS_RE.test(b.text))
      .map((b) => tightenToMatch(b, TONS_RE))
      .filter(
        (b) =>
          b.y0 >= anchor.y0 &&
          b.cy <= rowBot &&
          Math.abs(b.x0 - anchor.x0) <= rowStep * 0.6
      );
    if (tonsCands.length) {
      const tm = TONS_RE.exec(tonsCands[0].text);
      if (tm) tons = parseInt(tm[1], 10);
    }
    if (!TONS_TO_LEVELS[tons]) {
      const cropTons = await readTonsFromCrop(srcCanvas, anchor, rowStep, worker);
      if (cropTons) tons = cropTons;
    }
    const textLevel = level;
    level = resolveShipmentLevel(level, tons);

    // 3. Boost %: locate the teal-green pill directly by color, then read digits via high-contrast crop
    let boostPct = 0;
    let boostIsCertain = false;
    const pillBox = findGreenBoostPill(ctx, srcCanvas.width, srcCanvas.height, anchor, rowStep);
    // Pixels of a Shield hexagon can widen the box, so do not judge whether the pill is cut by its full width.
    if (pillBox) pillBox.bodyW = Math.min(pillBox.w, pillW * 0.95);
    let boostBox = pillBox;
    pillBoxes.push(pillBox);

    if (pillBox) {
      ({ value: boostPct, isCertain: boostIsCertain } = await readBoostFromPill(srcCanvas, pillBox, worker));
    }

    if (boostPct === 0) {
      const boostCands = boxes.filter(
        (b) =>
          b.x0 > anchor.x1 * 0.95 &&
          b.cy >= rowTop &&
          b.cy <= rowBot &&
          BOOST_RE.test(b.text)
      );
      if (boostCands.length) {
        const targetY = anchor.y0 + rowStep * 0.65;
        boostCands.sort((a, b) => {
          if (Boolean(a.isWord) !== Boolean(b.isWord)) return a.isWord ? -1 : 1;
          return Math.abs(a.cy - targetY) - Math.abs(b.cy - targetY);
        });
        boostBox = boostBox || boostCands[0];
        const m = BOOST_RE.exec(boostCands[0].text);
        if (m && Number(m[1]) <= MAX_BOOST_PCT) boostPct = Number(m[1]);
      }
    }

    // 4. QS Badge detection & silhouette match (anchored on green pill box)
    let badgeArea = null;
    if (pillBox) {
      badgeArea = [
        pillBox.x1 - pillBox.w * 0.48,
        pillBox.y0 - pillBox.h * 1.12,
        pillBox.x1 + pillBox.w * 0.08,
        pillBox.y0 - pillBox.h * 0.04,
      ];
    } else if (boostBox) {
      const ph = Math.max(20, boostBox.h);
      badgeArea = [boostBox.x1 - ph * 1.25, boostBox.y0 - ph * 1.95, boostBox.x1 + ph * 0.45, boostBox.y0 - ph * 0.15];
    }
    const badge = badgeArea
      ? readQsBadge(ctx, srcCanvas.width, srcCanvas.height, badgeArea, templates, artType)
      : { polarity: null, tech: null, score: null, bbox: null, uncertain: true };

    const uncertain = [];
    // Two of the LEVEL text, the weight and the orb ring have to agree. A weight of 2 tons fits two levels.
    const ringLevel = pillBox && !isPillCut(pillBox) ? inferShipmentRingLevel(ctx, srcCanvas.width, srcCanvas.height, pillBox, pillW) : 0;
    const weightLevel = TONS_TO_LEVELS[tons]?.length === 1 ? TONS_TO_LEVELS[tons][0] : 0;
    const witnesses = [textLevel, weightLevel, ringLevel].filter((value) => value === level).length;
    if (!level || (witnesses < 2 && !(textLevel === level && LEVEL_TO_TONS[level] === tons))) uncertain.push("level");
    if (!boostIsCertain) uncertain.push("boost");
    if (badge.uncertain) uncertain.push("qs");

    const rowRight = Math.max(
      anchor.x1,
      boostBox ? boostBox.x1 : anchor.x1,
      badge.bbox ? badge.bbox[2] : anchor.x1
    );

    detections.push({
      type: artType,
      level,
      boost_pct: boostPct,
      qs_polarity: badge.polarity,
      qs_tech: badge.tech,
      qs_match_score: badge.score,
      tons: tons || LEVEL_TO_TONS[level] || null,
      uncertain,
      clipped: !pillBox || isPillCut(pillBox),
      row: Math.round((anchor.y0 - anchors[0].box.y0) / rowStep),
      rowBbox: [anchor.x0, Math.max(0, rowTop), rowRight, rowBot],
      qsBadgeBbox: badge.bbox,
    });
  }

  const rows = detections.map(({ row, tons }, i) => ({ row, tons, pill: pillBoxes[i] }));
  return buildScanResult(srcCanvas, file.name, includeDebug, {
    planet: label || "Shipments (planet name not read)",
    locationKey: key,
    total,
    scroll: readShipmentsScroll(ctx, srcCanvas.width, srcCanvas.height, panel, rows, total),
    artifacts: detections,
  });
}

function renderDebugOverlay(srcCanvas, detections) {
  const maxDim = 1200;
  const scale = Math.min(1, maxDim / Math.max(srcCanvas.width, srcCanvas.height));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(srcCanvas.width * scale));
  out.height = Math.max(1, Math.round(srcCanvas.height * scale));
  const ctx = out.getContext("2d");
  ctx.drawImage(srcCanvas, 0, 0, out.width, out.height);

  ctx.lineWidth = 2;
  ctx.font = "600 13px system-ui, sans-serif";

  for (const d of detections) {
    const [rx0, ry0, rx1, ry1] = d.rowBbox.map((v) => v * scale);
    const color = d.qs_polarity ? "#ffd54f" : "#69f0ae";
    ctx.strokeStyle = color;
    ctx.strokeRect(rx0, ry0, rx1 - rx0, ry1 - ry0);

    if (d.qsBadgeBbox) {
      const [bx0, by0, bx1, by1] = d.qsBadgeBbox.map((v) => v * scale);
      ctx.strokeStyle = d.qs_polarity === "Light" ? "#ffffff" : "#ff66e0";
      ctx.strokeRect(bx0 - 2, by0 - 2, bx1 - bx0 + 4, by1 - by0 + 4);
    }

    let tag = `${d.type} L${d.level || "?"} +${d.boost_pct || "?"}%`;
    if (d.qs_polarity) tag += ` [${d.qs_polarity} QS: ${d.qs_tech}]`;
    const ty = Math.max(16, ry0 - 5);
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0,0,0,0.85)";
    ctx.strokeText(tag, rx0, ty);
    ctx.fillStyle = color;
    ctx.fillText(tag, rx0, ty);
    ctx.lineWidth = 2;
  }

  return out.toDataURL("image/jpeg", 0.84);
}

// ---------------------------------------------------------------------------
// 5. Aggregation & Discord Trade Message Formatter
// ---------------------------------------------------------------------------

export function aggregateArtifacts(fileResults) {
  const map = new Map();
  for (const f of fileResults) {
    for (const a of f.artifacts || []) {
      const key = JSON.stringify([a.type, a.level, a.boost_pct, a.qs_polarity || "", a.qs_tech || ""]);
      if (!map.has(key)) {
        map.set(key, {
          type: a.type,
          level: a.level,
          boost_pct: a.boost_pct,
          qs_polarity: a.qs_polarity,
          qs_tech: a.qs_tech,
          qty: 0,
        });
      }
      map.get(key).qty += 1;
    }
  }
  return Array.from(map.values()).sort(compareArtifacts);
}

function compareArtifacts(a, b) {
  return b.level - a.level
    || (TYPE_ORDER[a.type] ?? 99) - (TYPE_ORDER[b.type] ?? 99)
    || a.type.localeCompare(b.type)
    || Number(Boolean(b.qs_polarity)) - Number(Boolean(a.qs_polarity))
    || (a.qs_polarity || "").localeCompare(b.qs_polarity || "")
    || (a.qs_tech || "").localeCompare(b.qs_tech || "")
    || b.boost_pct - a.boost_pct;
}

const MAX_BOOST_SPREAD = 20; // percentage points between the lowest and highest boost in a row

function groupBoosts(items) {
  const groups = [];
  for (const item of [...items].sort(compareArtifacts)) {
    const group = groups.at(-1);
    if (group && group.level === item.level && group.type === item.type
        && (group.qs_polarity || "") === (item.qs_polarity || "")
        && (group.qs_tech || "") === (item.qs_tech || "")
        && Boolean(group.boost_pct) === Boolean(item.boost_pct) // 0 means no boost was read
        && group.boost_pct - item.boost_pct <= MAX_BOOST_SPREAD) {
      group.minBoost = item.boost_pct;
      group.qty += item.qty;
    } else {
      groups.push({ ...item, minBoost: item.boost_pct });
    }
  }
  return groups;
}

function formatBoost(item) {
  if (item.boost_pct <= 0) return "";
  if (item.minBoost === item.boost_pct) return `+${item.boost_pct}%`;
  return `+${item.minBoost}%–+${item.boost_pct}%`;
}

export const TYPE_EMOJI = {
  Weapon: "🔴",
  Shield: "🔵",
  Combat: "🟢",
  Drone: "🟠",
  Miner: "🟣",
  Trade: "📦",
  Support: "🟢",
  Transport: "🟡",
};

export const POLARITY_EMOJI = { Light: "⬜", Dark: "⬛" };

// ---------------------------------------------------------------------------
// "Looking for" picks: what goes in the WTB section and is held back from WTS
// ---------------------------------------------------------------------------

export const LOOKING_FOR_TYPES = ["Weapon", "Shield", "Combat", "Drone", "Miner", "Transport"];
export const MAX_ARTIFACT_LEVEL = 12;
export const MAX_MIN_BOOST = 999;

const LEGACY_TYPES = { Support: "Combat", Trade: "Transport" };

// One entry per pickable polarity + tech, in display order.
export function listQsBoosts(modules) {
  return LOOKING_FOR_TYPES.flatMap((type) =>
    modules
      .filter((m) => m.artifact_type === type)
      .flatMap((m) =>
        ["Light", "Dark"]
          .filter((polarity) => (polarity === "Light" ? m.light_qs : m.dark_qs))
          .map((polarity) => ({ key: `${polarity}:${m.id}`, polarity, tech: m.name, type, icon: m.icon }))
      )
  );
}

export async function loadQsBoosts(basePath = "qs_icons") {
  const resp = await fetch(`${basePath}/manifest.json?v=8`);
  if (!resp.ok) throw new Error(`Failed to load ${basePath}/manifest.json (${resp.status})`);
  return listQsBoosts((await resp.json()).modules);
}

// Turns anything (saved JSON, form values) into valid settings. Boost keys that no longer exist are
// dropped, unless the boost list is not available to check them against.
export function normalizeLookingFor(raw, boosts = null) {
  const src = raw && typeof raw === "object" ? raw : {};
  const list = (value) => (Array.isArray(value) ? value : []);
  const int = (value, max) => {
    const n = Math.floor(Number(value));
    return n > 0 ? Math.min(n, max) : 0;
  };
  const level = (value) => (int(value, Infinity) <= MAX_ARTIFACT_LEVEL ? int(value, Infinity) : 0);
  let minLevel = level(src.minLevel);
  let maxLevel = level(src.maxLevel);
  if (minLevel && maxLevel && minLevel > maxLevel) [minLevel, maxLevel] = [maxLevel, minLevel];
  return {
    types: LOOKING_FOR_TYPES.filter((t) => list(src.types).includes(t)),
    boosts: boosts
      ? boosts.map((b) => b.key).filter((key) => list(src.boosts).includes(key))
      : list(src.boosts).filter((key) => typeof key === "string"),
    minLevel, // 0 = any
    maxLevel, // 0 = any
    minBoost: int(src.minBoost, MAX_MIN_BOOST), // 0 = none
  };
}

// Splits scanned artifacts into those to offer and those to keep. `types` are type names and `boosts`
// are listQsBoosts() entries. The wanted level and minimum boost deliberately play no part here.
// `knownBoosts` is the full listQsBoosts() list: a badge read as anything else for its type is a misread.
export function splitOffers(aggregated, { types = [], boosts = [] }, knownBoosts) {
  const offered = [];
  const kept = [];
  const unrecognised = []; // The part of `kept` that is held back only because its tech was not recognised
  for (const item of aggregated) {
    const type = LEGACY_TYPES[item.type] || item.type;
    const unknownTech = item.qs_polarity && !knownBoosts.some(
      (b) => b.type === type && b.polarity === item.qs_polarity && b.tech === item.qs_tech
    );
    if (
      types.includes(type) ||
      boosts.some((b) => b.polarity === item.qs_polarity && b.tech === item.qs_tech)
    ) {
      kept.push(item);
    } else if (unknownTech && boosts.some((b) => b.type === type)) {
      kept.push(item);
      unrecognised.push(item);
    } else {
      offered.push(item);
    }
  }
  return { offered, kept, unrecognised };
}

function formatWantedLimits({ minLevel = 0, maxLevel = 0, minBoost = 0 }) {
  const parts = [];
  const lo = minLevel || 1;
  const hi = maxLevel || MAX_ARTIFACT_LEVEL;
  if (lo === hi) parts.push(`Lvl ${lo}`);
  else if (minLevel && !maxLevel && lo > 1) parts.push(`Lvl ${lo}+`);
  else if (lo > 1 || hi < MAX_ARTIFACT_LEVEL) parts.push(`Lvl ${lo}-${hi}`);
  if (minBoost) parts.push(`+${minBoost}% or more`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

const SERVER_TECH_EMOJIS = new Map(Object.entries({
  "Trade Burst": "1TradeBurst",
  Crunch: "2Crunch",
  "Hydro Rocket": "2HydroRocket",
  Laser: "3Laser",
  "Rocket Launcher": "3RocketLauncher",
  "Omega Shield": "4OmegaShield",
  "Mirror Shield": "4MirrorShield",
  Fortify: "5Fortify",
  "Delta Rocket": "5DeltaRocket",
  "Decoy Drone": "6DecoyDrone",
  "Rocket Drone": "6RocketDrone",
  "Cerberus Drone": "6CerbDrone",
}));

function formatTech(tech, enabled, bold = false) {
  const name = enabled && SERVER_TECH_EMOJIS.get(tech);
  if (name) return `:${name}:`;
  return bold ? `**${tech}**` : tech;
}

function wantedNames({ types = [], boosts = [] }, serverTechEmojis = false) {
  return [...types, ...boosts.map((b) => `${serverTechEmojis ? POLARITY_EMOJI[b.polarity] : b.polarity} ${formatTech(b.tech, serverTechEmojis)}`)];
}

// One-line summary of the picks for the page; empty when nothing is picked.
export function describeLookingFor(lookingFor) {
  const names = wantedNames(lookingFor);
  return names.length ? names.join(", ") + formatWantedLimits(lookingFor) : "";
}

// Em space + three-per-em space, close to the 1.375em width of a Discord emoji. Keeps the columns lined
// up on rows without a QS tech or polarity, where a symbol could be mistaken for a polarity square.
const EMPTY_EMOJI = "\u2003\u2004";

function formatServerArtifact(type, tech, polarity) {
  return [TYPE_EMOJI[type] || `**${type}**`,
    tech ? formatTech(tech, true, true) : EMPTY_EMOJI,
    POLARITY_EMOJI[polarity] || EMPTY_EMOJI,
  ].join(" ");
}

function formatWtbLines(lookingFor, style, serverTechEmojis) {
  const { types = [], boosts = [] } = lookingFor;
  if (!types.length && !boosts.length) return [];
  const limits = formatWantedLimits(lookingFor);
  if (style === "scannable") {
    if (serverTechEmojis) {
      return [
        `**WTB**${limits}`,
        ...types.map((type) => `• ${TYPE_EMOJI[type]} **Any ${type}**`),
        ...boosts.map((b) => `• ${formatServerArtifact(b.type, b.tech, b.polarity)}`),
      ];
    }
    return [
      `**WTB**${limits}`,
      ...types.map((t) => `• ${TYPE_EMOJI[t]} **${t}**`),
      ...boosts.map((b) => `• ${TYPE_EMOJI[b.type]} ${POLARITY_EMOJI[b.polarity]} ${formatTech(b.tech, false, true)}`),
    ];
  }
  const names = wantedNames(lookingFor, serverTechEmojis);
  if (style === "compact") return [`**[WTB]**${limits} ${names.join(", ")}`];
  return [`**WTB**${limits}`, ...names.map((name) => `• ${name}`)];
}

function formatCompactItem(item, serverTechEmojis) {
  const details = [];
  if (item.boost_pct > 0) details.push(formatBoost(item));
  if (item.qs_polarity) {
    const tech = item.qs_tech ? `: ${formatTech(item.qs_tech, serverTechEmojis)}` : "";
    const polarity = serverTechEmojis ? POLARITY_EMOJI[item.qs_polarity] : item.qs_polarity;
    details.push(`${polarity} QS${tech}`);
  }
  const d = details.length ? ` (${details.join(", ")})` : "";
  return `${item.qty}x ${item.type}${d}`;
}

function formatScannableLine(item, serverTechEmojis) {
  const emoji = TYPE_EMOJI[item.type] || "▫️";
  const boost = item.boost_pct > 0 ? ` \`${formatBoost(item)}\`` : "";
  if (serverTechEmojis) {
    return `• ${formatServerArtifact(item.type, item.qs_tech, item.qs_polarity)} ${item.qty}×${boost}`;
  }
  let qs = "";
  if (item.qs_polarity) {
    const tech = item.qs_tech ? ` ${formatTech(item.qs_tech, false, true)}` : "";
    qs = ` — ${POLARITY_EMOJI[item.qs_polarity]}${tech}`;
  }
  return `• ${item.qty}× ${emoji} **${item.type}**${boost}${qs}`;
}

const TOOL_CREDIT_LINE = "-# Scanned with [HS Artifact Scanner](<https://www.gebrial.ca/hades-star-artifacts/>)";

// `aggregated` holds only the artifacts to offer; `lookingFor` takes the same picks as splitOffers()
// plus the wanted minLevel, maxLevel and minBoost.
export function formatDiscordMessage(
  aggregated,
  { style = "scannable", lookingFor = {}, ign = "", note = "", includeCredit = false, serverTechEmojis = false } = {}
) {
  const total = aggregated.reduce((acc, it) => acc + it.qty, 0);
  const wtbLines = formatWtbLines(lookingFor, style, serverTechEmojis && style !== "table");
  if (total === 0 && !wtbLines.length) return "No artifacts detected.";

  const ignClean = ign.trim();
  const noteClean = note.trim();

  if (total === 0) {
    const lines = [...wtbLines];
    if (noteClean) lines.push(noteClean);
    if (includeCredit) lines.push(TOOL_CREDIT_LINE);
    return lines.join("\n");
  }

  const grouped = groupBoosts(aggregated);
  if (style === "table") {
    const rows = grouped.map((it) => [
      it.level > 0 ? String(it.level) : "-",
      `${it.qty}x`,
      it.type,
      formatBoost(it) || "-",
      it.qs_polarity ? `${it.qs_polarity}: ${it.qs_tech || "Unknown"}` : "-",
    ]);
    const headers = ["Lvl", "Qty", "Type", "Boost", "QS Tech"];
    const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
    const padRow = (cols) => cols.map((c, i) => (i === 0 ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ");
    const sep = widths.map((w) => "─".repeat(w)).join("  ");

    const lines = [
      `### WTS Artifacts (${total})${ignClean ? ` — IGN: \`${ignClean}\`` : ""}`,
      "```",
      padRow(headers),
      sep,
      ...rows.map(padRow),
      "```",
    ];
    lines.push(...wtbLines);
    if (noteClean) lines.push(noteClean);
    if (includeCredit) lines.push(TOOL_CREDIT_LINE);
    return lines.join("\n");
  }

  const byLevel = new Map();
  for (const it of grouped) {
    if (!byLevel.has(it.level)) byLevel.set(it.level, []);
    byLevel.get(it.level).push(it);
  }
  const levels = Array.from(byLevel.keys()).sort((a, b) => b - a);
  const lines = [];

  if (style === "compact") {
    lines.push(`**[WTS] Artifacts (${total} total)**${ignClean ? ` — IGN: \`${ignClean}\`` : ""}`);
    for (const lvl of levels) {
      const items = byLevel.get(lvl);
      const label = lvl > 0 ? `Lvl ${lvl}` : "Other";
      lines.push(`• **${label}:** ${items.map((item) => formatCompactItem(item, serverTechEmojis)).join(", ")}`);
    }
    lines.push(...wtbLines);
    if (noteClean) lines.push(noteClean);
    if (includeCredit) lines.push(TOOL_CREDIT_LINE);
    return lines.join("\n");
  }

  // Default: "scannable" — color-coded emojis matching in-game hexagons, 1 item per line, grouped by level
  lines.push(`### WTS Artifacts (${total})${ignClean ? ` — IGN: \`${ignClean}\`` : ""}`);
  for (let idx = 0; idx < levels.length; idx++) {
    const lvl = levels[idx];
    const items = byLevel.get(lvl);
    const label = lvl > 0 ? `Lvl ${lvl}` : "Other";
    if (idx > 0) lines.push("");
    lines.push(`**${label}**`);
    for (const it of items) lines.push(formatScannableLine(it, serverTechEmojis));
  }
  if (wtbLines.length || noteClean || includeCredit) lines.push("");
  lines.push(...wtbLines);
  if (noteClean) lines.push(noteClean);
  if (includeCredit) lines.push(TOOL_CREDIT_LINE);
  return lines.join("\n");
}
