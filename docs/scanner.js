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
  if (std >= 5.0 && p15 <= 32.0) return "Dark";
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
  for (const t of templates) {
    const raw = nccScore(sil, t.silhouette);
    if (raw < threshold) continue; // Validate threshold BEFORE applying ranking priors
    let bonus = 0;
    if (t.qsEnabled) bonus += 0.06;
    if (artifactType && t.artifactType && t.artifactType.toLowerCase() === artifactType.toLowerCase()) {
      bonus += 0.06;
    }
    const rank = raw + bonus;
    if (rank > bestRank) {
      bestRank = rank;
      bestRaw = raw;
      bestName = t.name;
    }
  }
  return bestName !== null
    ? { name: bestName, score: bestRaw }
    : { name: null, score: 0 };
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

// OCR confidence (0-100) a planet name reading needs when another crop size agrees with it, and when none does.
const MIN_AGREED_CONFIDENCE = 50;
const MIN_LONE_CONFIDENCE = 70;

/** Tidy one reading of a planet name. Players can type any name, so the text itself is not validated. */
function cleanPlanetName(text) {
  const name = text
    .replace(/\s+/g, " ")
    .trim()
    // A lone I, II or III reads as a mix of I, l, | and !. Digits are kept, as the name may have them.
    .replace(/ [Il|!]{1,3}$/, (numeral) => " " + "I".repeat(numeral.length - 1));
  return /[\p{L}\p{N}]/u.test(name) ? name : null;
}

/** Enlarge a crop and stretch its own contrast to dark text on white. */
function renderDimTextCrop(srcCanvas, x0, y0, x1, y1, scale) {
  const pad = 20;
  const w = Math.round((x1 - x0) * scale);
  const h = Math.round((y1 - y0) * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w + pad * 2;
  canvas.height = h + pad * 2;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(srcCanvas, x0, y0, x1 - x0, y1 - y0, pad, pad, w, h);
  const img = ctx.getImageData(pad, pad, w, h);
  const d = img.data;
  const gray = new Float32Array(w * h);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  }
  const sorted = gray.slice().sort();
  const background = sorted[Math.floor(sorted.length * 0.5)];
  const range = Math.max(18, sorted[Math.floor(sorted.length * 0.995)] - background);
  for (let i = 0; i < gray.length; i++) {
    // The pixel array clamps to 0-255.
    d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = 255 - ((gray[i] - background - range * 0.15) * 255) / (range * 0.75);
  }
  ctx.putImageData(img, pad, pad);
  return canvas;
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
 * Read the planet name under the SHIPMENTS title. Full-page OCR can skip that small dim line or join it
 * to the bar and tonnage below it, so it is read from its own enlarged crop. Returns a name that two
 * sizes of the crop agree on, else the most confident reading, or null if none is confident.
 */
async function readPlanetName(srcCanvas, ctx, boxes, worker) {
  const title = boxes
    .flatMap((b) => (b.isWord ? [] : b.words))
    .find((w) => w.text.toUpperCase().replace(/[^A-Z]/g, "") === "SHIPMENTS");
  if (!title) return null;

  // Everything in the header scales with the width of the title.
  const unit = title.x1 - title.x0;
  const cx = (title.x0 + title.x1) / 2;
  const x0 = Math.max(0, Math.round(cx - unit * 1.15));
  const x1 = Math.min(srcCanvas.width, Math.round(cx + unit * 1.15));
  const titleBottom = findTitleBottom(ctx, title);
  const y0 = Math.round(titleBottom + unit * 0.1);
  const y1 = Math.min(srcCanvas.height, Math.round(titleBottom + unit * 0.27));
  if (x1 - x0 < 12 || y1 - y0 < 5) return null;

  const readings = [];
  await worker.setParameters({ tessedit_pageseg_mode: "7" });
  try {
    for (const targetUnit of [440, 320, 600]) {
      const crop = renderDimTextCrop(srcCanvas, x0, y0, x1, y1, targetUnit / unit);
      const { text, confidence } = (await worker.recognize(crop)).data;
      const name = cleanPlanetName(text || "");
      if (!name || confidence < MIN_AGREED_CONFIDENCE) continue;
      if (readings.some((r) => r.name === name)) return name;
      readings.push({ name, confidence });
    }
  } finally {
    await worker.setParameters({ tessedit_pageseg_mode: "3" });
  }
  const best = readings.sort((a, b) => b.confidence - a.confidence)[0];
  return best && best.confidence >= MIN_LONE_CONFIDENCE ? best.name : null;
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

  // The digits span about 28-74% of the pill's height. Hexagon rings can overlap the part above them.
  const y0 = Math.max(0, Math.round(pill.y0 + pill.h * 0.22));
  const y1 = Math.min(srcCanvas.height, Math.round(pill.y1 - pill.h * 0.18));
  const x0 = Math.max(0, Math.round(pill.x1 - pill.h * 1.72));

  // Pass 1: digits + '%' together (anchored by '%', prevents dropping the trailing digit)
  const x1Full = Math.min(srcCanvas.width, Math.round(pill.x1 - pill.h * 0.18));
  const fullTxt = await ocrSlice(x0, x1Full, y0, y1, "+0123456789%", "7");
  // The '+' stays in the crop only when there are two digits. Allow it, or OCR reads it as a 1.
  let m = /(\d{3,4})%/.exec(fullTxt) || /^\+(\d{2})%/.exec(fullTxt);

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

  if (!m) return 0;
  let val = parseInt(m[1], 10);
  if (val >= 1000 && String(val).startsWith("1")) {
    val = parseInt(String(val).slice(1), 10);
  }
  return val <= MAX_BOOST_PCT ? val : 0;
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
  const pills = [];
  const stack = [];
  // The game UI can occupy a small part of the image, especially after clipboard scaling.
  const minDim = Math.min(imgW, imgH);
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
      const ratio = fillW / fillH;
      // The text leaves 71-83% of a pill's box filled. Scaled map lines reach at most 65%.
      if (fillW >= minW && fillW <= maxW && fillH >= minH && fillH <= maxH &&
          ratio >= 1.6 && ratio <= 4.2 && area >= fillW * fillH * 0.68) {
        // Include the mint border. The height is at least the usual share of the width because
        // a mouse pointer can hide the lower part of a pill.
        const border = Math.round(1.5 + fillW * 0.025);
        const x0 = Math.max(0, minX - border);
        const y0 = Math.max(0, minY - border);
        const x1 = Math.min(imgW, maxX + 1 + border);
        const y1 = Math.min(imgH, minY + Math.max(fillH, Math.round(fillW * 0.44)) + border);
        pills.push({ x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2 });
      }
    }
  }

  pills.sort((a, b) => Math.round(a.y0 / 40) - Math.round(b.y0 / 40) || a.x0 - b.x0);
  return pills;
}

function inferHighLevelFromHexRing(ctx, imgW, imgH, pill, { raisedRing = false, compact = false } = {}) {
  // Fallback when the bottom mint level square is scrolled off behind Deposited Hydrogen:
  // Inspect the glowing orb ring at [12h, 4h, 6h, 8h] around the hexagon center.
  const cx = pill.cx;
  const centerOffset = raisedRing ? 0.615 : compact ? 0.69 : 0.92;
  const cy = pill.y1 + pill.w * centerOffset;
  const rOrb = pill.w * 0.30;
  const half = Math.max(3, Math.round(pill.w * 0.10));
  // Slide each patch up and down to land on its orb. Without this, a pill box that is
  // one pixel off can turn a level 11 ring into a level 10 one.
  const slide = Math.round(pill.w * 0.07);

  function brightCount(deg) {
    const rad = ((deg - 90) * Math.PI) / 180;
    const ox = Math.round(cx + rOrb * Math.cos(rad));
    const oy = Math.round(cy + rOrb * Math.sin(rad));
    const x0 = Math.max(0, ox - half);
    const y0 = Math.max(0, oy - half - slide);
    const x1 = Math.min(imgW, ox + half + 1);
    const y1 = Math.min(imgH, oy + half + slide + 1);
    if (x1 <= x0 || y1 <= y0) return 0;
    const w = x1 - x0;
    const d = ctx.getImageData(x0, y0, w, y1 - y0).data;
    const rows = new Array(y1 - y0).fill(0);
    for (let i = 0; i < d.length; i += 4) {
      if (Math.max(d[i], d[i + 1], d[i + 2]) >= 220) rows[Math.floor(i / 4 / w)]++;
    }
    let best = 0;
    for (let start = 0; start <= Math.max(0, rows.length - (half * 2 + 1)); start++) {
      let count = 0;
      for (let row = start; row < Math.min(rows.length, start + half * 2 + 1); row++) count += rows[row];
      best = Math.max(best, count);
    }
    return best;
  }

  const v12 = brightCount(0);
  const v4 = brightCount(128);
  const v6 = brightCount(180);
  const v8 = brightCount(232);
  // Resolution-independent bright-pixel ratio across the 4 sampled patches
  const patchArea = (half * 2 + 1) * (half * 2 + 1);
  const totalSampled = patchArea * 4;
  if ((v12 + v4 + v6 + v8) / Math.max(1, totalSampled) < 0.14) return 0;
  if (raisedRing && Math.min(v12, v4, v8) < patchArea * 0.14) return 0;
  // Lvl 11 has 3 giant orbs at 12h/4h/8h and a small orb at 6h
  if (v6 < 1.3 * Math.min(v4, v8)) return 11;
  // Lvl 10 has 2 giant orbs at 12h and 6h
  if (v12 >= 0.92 * v6) return 10;
  // Lvl 9 has 1 giant orb at 6h
  return 9;
}

async function readStorageCardLevelFromPill(srcCanvas, ctx, pill, worker) {
  // Search bottom-left of card for the solid bright mint-green level square
  const sx0 = Math.max(0, Math.round(pill.x0 - pill.w * 0.25));
  const sx1 = Math.min(srcCanvas.width, Math.round(pill.x0 + pill.w * 0.30));
  const sy0 = Math.max(0, Math.round(pill.y1 + pill.w * 1.65));
  const sy1 = Math.min(srcCanvas.height, Math.round(pill.y1 + pill.w * 2.35));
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
      bw > pill.w * 0.32 || bh > pill.w * 0.32 || bw / bh < 0.7 || bw / bh > 1.4) return 0;

  const bx0 = sx0 + minX + 2;
  const by0 = sy0 + minY + 2;
  const bx1 = sx0 + maxX - 1;
  const by1 = sy0 + maxY - 1;
  const cw = bx1 - bx0;
  const ch = by1 - by0;
  if (cw < 6 || ch < 6) return 0;

  const scale = 3;
  const pad = 24;
  const crop = document.createElement("canvas");
  crop.width = cw * scale + pad * 2;
  crop.height = ch * scale + pad * 2;
  const cctx = crop.getContext("2d", { willReadFrequently: true });
  cctx.fillStyle = "#ffffff";
  cctx.fillRect(0, 0, crop.width, crop.height);
  cctx.imageSmoothingEnabled = true;
  cctx.drawImage(srcCanvas, bx0, by0, cw, ch, pad, pad, cw * scale, ch * scale);

  const img = cctx.getImageData(pad, pad, cw * scale, ch * scale);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    let v = ((g - 60) * 255) / (175 - 60);
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  cctx.putImageData(img, pad, pad);

  await worker.setParameters({
    tessedit_pageseg_mode: "8",
    tessedit_char_whitelist: "0123456789",
  });
  const res = await worker.recognize(crop);
  await worker.setParameters({
    tessedit_pageseg_mode: "3",
    tessedit_char_whitelist: "",
  });
  const txt = (res?.data?.text || "").replace(/\D+/g, "");
  if (!txt) return 0;
  const lvl = parseInt(txt, 10);
  return lvl >= 1 && lvl <= 12 ? lvl : 0;
}

async function readStorageCardBoostFromPill(srcCanvas, pill, worker) {
  // Small text can fail to read in one crop and succeed in a slightly different one.
  return (await readStorageCardBoostCrop(srcCanvas, pill, worker, 0.08, 3)) ||
    (await readStorageCardBoostCrop(srcCanvas, pill, worker, 0.11, 5));
}

async function readStorageCardBoostCrop(srcCanvas, pill, worker, leftTrim, scale) {
  // Trim inside the mint border of the '+ 358%' pill
  const x0 = Math.max(0, Math.round(pill.x0 + pill.w * leftTrim));
  const x1 = Math.min(srcCanvas.width, Math.round(pill.x1 - pill.w * 0.06));
  const y0 = Math.max(0, Math.round(pill.y0 + pill.h * 0.16));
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

async function parseStorageStation(
  srcCanvas, ctx, templates, worker, includeDebug, filename, stationName = "Artifact Storage Station"
) {
  // Anchor on every mint-bordered '+ NNN%' boost pill (catches both full rows and partially-scrolled bottom rows!)
  const pills = findStorageBoostPills(ctx, srcCanvas.width, srcCanvas.height);
  const detections = [];
  const widestPill = Math.max(0, ...pills.map((p) => p.w));

  for (const pill of pills) {
    // Carried artifacts use smaller cards (about 0.7x) with the ring closer to the pill.
    const compact = pill.w < widestPill * 0.85;
    // 1. Classify artifact type from glowing hexagon below the pill
    const hx0 = pill.cx - pill.w * 0.50;
    const hx1 = pill.cx + pill.w * 0.50;
    const hy0 = pill.y1 + pill.w * 0.38;
    const hy1 = pill.y1 + pill.w * 1.42;
    const artType = classifyHexagonArtifactType(ctx, srcCanvas.width, srcCanvas.height, hx0, hy0, hx1, hy1);
    if (!artType) continue;

    // 2. Read boost % directly from inside the pill
    const boostPct = await readStorageCardBoostFromPill(srcCanvas, pill, worker);

    // 3. Read level from bottom-left mint square (or infer from hexagon orb ring if scrolled off)
    let level = await readStorageCardLevelFromPill(srcCanvas, ctx, pill, worker);
    if (level <= 1) {
      // OCR can drop a digit and read 11 as 1. The three giant orbs of a level 11 ring settle it.
      const ringLevel = inferHighLevelFromHexRing(ctx, srcCanvas.width, srcCanvas.height, pill, { compact });
      if (level === 0 || ringLevel === 11) level = ringLevel;
    }
    let raisedRing = false;
    if (level === 0 && boostPct) {
      // Cards with research timers place the ring and the QS badge closer to the boost pill.
      level = inferHighLevelFromHexRing(ctx, srcCanvas.width, srcCanvas.height, pill, { raisedRing: true });
      raisedRing = level > 0;
    }
    // Small map markers can resemble a pill and even have a nearby glow.
    if (!boostPct && (pill.w < 48 || !level)) continue;

    // 4. Check upper-right corner of card for Light or Dark QS tech badge
    let qsPolarity = null;
    let qsTech = null;
    let qsScore = null;
    let qsBadgeBbox = null;

    const qx0 = pill.x1 - pill.w * 0.34;
    const qx1 = pill.x1 + pill.w * 0.25;
    const qy0 = pill.y1 - (raisedRing ? pill.w * 0.16 : pill.h * 0.08);
    const qy1 = pill.y1 + pill.w * (raisedRing ? 0.38 : 0.58);
    const found = tightenBadgeBox(ctx, srcCanvas.width, srcCanvas.height, qx0, qy0, qx1, qy1);
    if (found) {
      qsBadgeBbox = found.bbox;
      qsPolarity = found.polarity;
      const match = matchQsTech(found.gray, found.w, found.h, qsPolarity, templates, artType);
      qsScore = Number(match.score.toFixed(3));
      qsTech = match.name || "Unknown";
    }

    const cardX0 = Math.max(0, Math.round(pill.x0 - pill.w * 0.22));
    const cardY0 = Math.max(0, Math.round(pill.y0 - 4));
    const cardX1 = Math.min(srcCanvas.width, Math.round(pill.x1 + pill.w * 0.22));
    const cardY1 = Math.min(srcCanvas.height, Math.round(pill.y1 + pill.w * 2.25));

    detections.push({
      type: artType,
      level,
      boost_pct: boostPct,
      qs_polarity: qsPolarity,
      qs_tech: qsTech,
      qs_match_score: qsScore,
      rowBbox: [cardX0, cardY0, cardX1, cardY1],
      qsBadgeBbox,
    });
  }

  return {
    filename,
    width: srcCanvas.width,
    height: srcCanvas.height,
    planet: stationName,
    count: detections.length,
    artifacts: detections,
    debugImage: includeDebug ? renderDebugOverlay(srcCanvas, detections) : null,
  };
}

export async function scanScreenshotFile(file, templates, { includeDebug = true, onProgress } = {}) {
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

  // Artifact Container and Artifact Storage Station share the stored-card layout.
  const fullUpper = boxes.map((b) => b.text.toUpperCase()).join(" ");
  const isArtifactContainer = /\bARTIFACT\s*CONTAINER\b/.test(fullUpper);
  const isResearchStation = fullUpper.includes("RESEARCH") && fullUpper.includes("STATION");
  const isStorageStation = (fullUpper.includes("STORAGE") && fullUpper.includes("STATION")) ||
    /STORED\s*ARTIFACTS/.test(fullUpper);
  if (isArtifactContainer || (isStorageStation && !isResearchStation)) {
    const stationName = isArtifactContainer ? "Artifact Container" : "Artifact Storage Station";
    return parseStorageStation(srcCanvas, ctx, templates, worker, includeDebug, file.name, stationName);
  }

  let anchors = findShipmentAnchors(boxes, true);

  if (!anchors.length) {
    // Geometric fallback: if header OCR missed STORAGE STATION, check for Storage Station mint-bordered pills
    if (!isResearchStation && findStorageBoostPills(ctx, srcCanvas.width, srcCanvas.height).length > 0) {
      return parseStorageStation(srcCanvas, ctx, templates, worker, includeDebug, file.name);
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
      const sparseBoxes = extractOcrBoxes(await worker.recognize(scaled), scale);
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

  const planet = await readPlanetName(srcCanvas, ctx, boxes, worker);
  if (!anchors.length) {
    return {
      filename: file.name,
      width: srcCanvas.width,
      height: srcCanvas.height,
      planet,
      count: 0,
      artifacts: [],
      debugImage: includeDebug ? srcCanvas.toDataURL("image/jpeg", 0.84) : null,
    };
  }

  // Rows are 1.29x as far apart as the word ARTIFACT is wide. OCR box heights vary too much to measure by.
  const estimates = anchors.map(({ box, splitRowStep }) => {
    const word = box.words.find((w) => /^ARTIFACT$/i.test(w.text));
    return splitRowStep || (word ? (word.x1 - word.x0) * 1.29 : box.h * 5.2);
  }).sort((a, b) => a - b);
  let rowStep = estimates[Math.floor(estimates.length / 2)];
  // Measure the real spacing, ignoring rows OCR missed and the gap above the transport's own shipments.
  const diffs = anchors.slice(1)
    .map(({ box }, i) => box.y0 - anchors[i].box.y0)
    .filter((diff) => diff <= rowStep * 1.5)
    .sort((a, b) => a - b);
  if (diffs.length) rowStep = diffs[Math.floor(diffs.length / 2)];

  const detections = [];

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
    level = resolveShipmentLevel(level, tons);

    // 3. Boost %: locate the teal-green pill directly by color, then read digits via high-contrast crop
    let boostPct = 0;
    const pillBox = findGreenBoostPill(ctx, srcCanvas.width, srcCanvas.height, anchor, rowStep);
    let boostBox = pillBox;

    if (pillBox) {
      boostPct = await readBoostFromPill(srcCanvas, pillBox, worker);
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
        if (m) boostPct = parseInt(m[1], 10);
      }
    }

    // 4. QS Badge detection & silhouette match (anchored on green pill box)
    let qsPolarity = null;
    let qsTech = null;
    let qsScore = null;
    let qsBadgeBbox = null;

    if (pillBox) {
      const sx0 = pillBox.x1 - pillBox.w * 0.48;
      const sx1 = pillBox.x1 + pillBox.w * 0.08;
      const sy0 = pillBox.y0 - pillBox.h * 1.12;
      const sy1 = pillBox.y0 - pillBox.h * 0.04;

      const found = tightenBadgeBox(ctx, srcCanvas.width, srcCanvas.height, sx0, sy0, sx1, sy1);
      if (found) {
        qsBadgeBbox = found.bbox;
        qsPolarity = found.polarity;
        const match = matchQsTech(found.gray, found.w, found.h, qsPolarity, templates, artType);
        qsScore = Number(match.score.toFixed(3));
        qsTech = match.name || "Unknown";
      }
    } else if (boostBox) {
      const ph = Math.max(20, boostBox.h);
      const sx0 = boostBox.x1 - ph * 1.25;
      const sx1 = boostBox.x1 + ph * 0.45;
      const sy0 = boostBox.y0 - ph * 1.95;
      const sy1 = boostBox.y0 - ph * 0.15;

      const found = tightenBadgeBox(ctx, srcCanvas.width, srcCanvas.height, sx0, sy0, sx1, sy1);
      if (found) {
        qsBadgeBbox = found.bbox;
        qsPolarity = found.polarity;
        const match = matchQsTech(found.gray, found.w, found.h, qsPolarity, templates, artType);
        qsScore = Number(match.score.toFixed(3));
        qsTech = match.name || "Unknown";
      }
    }

    const rowRight = Math.max(
      anchor.x1,
      boostBox ? boostBox.x1 : anchor.x1,
      qsBadgeBbox ? qsBadgeBbox[2] : anchor.x1
    );

    detections.push({
      type: artType,
      level,
      boost_pct: boostPct,
      qs_polarity: qsPolarity,
      qs_tech: qsTech,
      qs_match_score: qsScore,
      rowBbox: [anchor.x0, Math.max(0, rowTop), rowRight, rowBot],
      qsBadgeBbox,
    });
  }

  let debugImage = null;
  if (includeDebug) {
    debugImage = renderDebugOverlay(srcCanvas, detections);
  }

  return {
    filename: file.name,
    width: srcCanvas.width,
    height: srcCanvas.height,
    planet,
    count: detections.length,
    artifacts: detections,
    debugImage,
  };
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

    let tag = `${d.type} L${d.level} +${d.boost_pct}%`;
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
