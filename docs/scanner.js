/**
 * Hades' Star: Dark Nebula — 100% Client-Side Artifact Scanner
 *
 * Runs completely in the browser (GitHub Pages compatible, zero backend):
 *  - Tesseract.js (WASM) for Shipments text: planet name, artifact type, level, boost %
 *  - Pure Canvas / Float32Array computer vision for QS badge detection, Light vs Dark
 *    classification, and polarity-invariant 32x32 silhouette matching against all 60
 *    HadesSpace module icons.
 */

const ARTIFACT_TYPE_RE =
  /\b(MINER|COMBAT|DRONE|SHIELD|WEAPON|TRADE|SUPPORT|TRANSPORT)\s*ARTIFACT\b/i;
const LEVEL_RE = /L[E3][VW][E3][LI1]\s*(\d{1,2})/i;
const BOOST_RE = /(\d{2,4})\s*%/;
const TONS_RE = /\b(\d{1,3})\s*tons?\b/i;
const TONS_TO_LEVEL = {
  8: 9,
  20: 10,
  40: 11,
};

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

  // 1. Check Light QS badge (bright white rounded square)
  let lCount = 0, lx0 = sw, ly0 = sh, lx1 = -1, ly1 = -1;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      if (gray[y * sw + x] >= 205) {
        lCount++;
        if (x < lx0) lx0 = x;
        if (x > lx1) lx1 = x;
        if (y < ly0) ly0 = y;
        if (y > ly1) ly1 = y;
      }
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

  // 2. Check Dark QS badge (black rounded square darker than panel)
  let dCount = 0, dx0 = sw, dy0 = sh, dx1 = -1, dy1 = -1;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      if (gray[y * sw + x] <= 22) {
        dCount++;
        if (x < dx0) dx0 = x;
        if (x > dx1) dx1 = x;
        if (y < dy0) dy0 = y;
        if (y > dy1) dy1 = y;
      }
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
    const resp = await fetch(`${basePath}/silhouettes.json?v=7`);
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
  })();
  return qsTemplatesPromise;
}

function matchQsTech(badgeGray, bw, bh, polarity, templates, artifactType, threshold = 0.42) {
  if (!templates.length) return { name: null, score: 0 };
  const sil = badgeGrayToSilhouette(badgeGray, bw, bh, polarity === "Light");
  let bestName = null;
  let bestRaw = -1;
  let bestRank = -1;
  for (const t of templates) {
    const raw = nccScore(sil, t.silhouette);
    let bonus = 0;
    if (t.qsEnabled) bonus += 0.08;
    if (artifactType && t.artifactType && t.artifactType.toLowerCase() === artifactType.toLowerCase()) {
      bonus += 0.08;
    }
    const rank = raw + bonus;
    if (rank > bestRank) {
      bestRank = rank;
      bestRaw = raw;
      bestName = t.name;
    }
  }
  return bestRaw >= threshold
    ? { name: bestName, score: bestRaw }
    : { name: null, score: bestRaw };
}

// ---------------------------------------------------------------------------
// 3. Tesseract.js Worker + Contrast-Boosted Preprocessing
// ---------------------------------------------------------------------------

async function getOcrWorker(onProgress) {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      if (typeof Tesseract === "undefined") {
        throw new Error("Tesseract.js failed to load from CDN.");
      }
      if (onProgress) onProgress("Loading OCR engine (first visit downloads ~12 MB)...");
      const worker = await Tesseract.createWorker("eng", 1, {
        logger: (m) => {
          if (onProgress && m.status && typeof m.progress === "number") {
            const pct = Math.round(m.progress * 100);
            if (m.status.includes("loading") || m.status.includes("initializing")) {
              onProgress(`OCR: ${m.status} (${pct}%)`);
            }
          }
        },
      });
      return worker;
    })();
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

function extractOcrBoxes(ocrResult) {
  const boxes = [];
  const lines = ocrResult?.data?.lines || [];
  for (const line of lines) {
    const text = (line.text || "").trim();
    if (!text || !line.bbox) continue;
    const { x0, y0, x1, y1 } = line.bbox;
    boxes.push({
      x0, y0, x1, y1,
      cx: (x0 + x1) / 2,
      cy: (y0 + y1) / 2,
      w: Math.max(1, x1 - x0),
      h: Math.max(1, y1 - y0),
      text,
      score: (line.confidence || 0) / 100,
    });
  }
  // Also include individual words that match boost % (in case Tesseract merged a row into one line)
  const words = ocrResult?.data?.words || [];
  for (const word of words) {
    const text = (word.text || "").trim();
    if (!text || !word.bbox) continue;
    if (BOOST_RE.test(text)) {
      const { x0, y0, x1, y1 } = word.bbox;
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

function extractPlanetName(boxes) {
  const ship = boxes.find((b) => !b.isWord && b.text.toUpperCase() === "SHIPMENTS");
  if (!ship) return null;
  const cands = boxes.filter(
    (b) =>
      !b.isWord &&
      b.y0 >= ship.y1 - 5 &&
      b.y0 <= ship.y1 + ship.h * 2.5 &&
      !["SHIPMENT", "DESTINATION", "REWARD"].includes(b.text.toUpperCase()) &&
      !/^\d+\/\d+$/.test(b.text)
  );
  if (!cands.length) return null;
  cands.sort((a, b) => Math.abs(a.cx - ship.cx) - Math.abs(b.cx - ship.cx));
  return cands[0].text;
}

// ---------------------------------------------------------------------------
// 4. Main Screenshot Parser + Debug Overlay Renderer
// ---------------------------------------------------------------------------

function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : s;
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
  const ys = [];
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
        ys.push(y);
      }
    }
  }
  if (xs.length < 150) return null;
  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  const x0 = xs[Math.floor(xs.length * 0.02)];
  const x1 = xs[Math.min(xs.length - 1, Math.floor(xs.length * 0.98))];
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
      const isMintDigit = g > r + 20 && b > r + 8 && g >= 126 && g <= 202 && (b - g) <= 2 && (g - b) <= 28;
      if (!isMintDigit) {
        d[i] = d[i + 1] = d[i + 2] = 255;
      } else {
        let v = 255 - ((g - 126) * 255) / (166 - 126);
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        d[i] = d[i + 1] = d[i + 2] = v;
      }
      d[i + 3] = 255;
    }
    cctx.putImageData(img, pad, pad);

    await worker.setParameters({
      tessedit_pageseg_mode: psm,
      tessedit_char_whitelist: whitelist,
    });
    const res = await worker.recognize(crop);
    return (res?.data?.text || "").replace(/\s+/g, "");
  }

  const y0 = Math.max(0, Math.round(pill.y0 + pill.h * 0.14));
  const y1 = Math.min(srcCanvas.height, Math.round(pill.y1 - pill.h * 0.10));
  const x0 = Math.max(0, Math.round(pill.x1 - pill.h * 1.54));

  // Pass 1: digits + '%' together (anchored by '%', prevents dropping the trailing digit)
  const x1Full = Math.min(srcCanvas.width, Math.round(pill.x1 - pill.h * 0.18));
  const fullTxt = await ocrSlice(x0, x1Full, y0, y1, "0123456789%", "7");
  let m = /(\d{3,4})%/.exec(fullTxt);

  // Pass 2: digits-only slice (excluding '%') if '%' wasn't read cleanly
  if (!m) {
    const x1Digits = Math.min(srcCanvas.width, Math.round(pill.x1 - pill.h * 0.62));
    const digTxt = (await ocrSlice(x0, x1Digits, y0, y1, "0123456789", "7")).replace(/\D+/g, "");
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
  return val;
}

async function readLevelFromCrop(srcCanvas, anchor, rowStep, worker) {
  // Crop the full 'LEVEL N' line right under '<TYPE> ARTIFACT'
  const x0 = Math.max(0, Math.round(anchor.x0 - 4));
  const y0 = Math.max(0, Math.round(anchor.y0 + rowStep * 0.15));
  const x1 = Math.min(srcCanvas.width, Math.round(anchor.x0 + rowStep * 0.85));
  const y1 = Math.min(srcCanvas.height, Math.round(anchor.y0 + rowStep * 0.37));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 10 || ch < 6) return 0;

  const scale = 2.5;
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
  for (let i = 0, p = 0; i < grays.length; i++, p += 4) {
    grays[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  }
  const lo = Math.max(26, percentile(grays, 35) + 6);
  const hi = Math.max(lo + 25, percentile(grays, 98));
  for (let i = 0, p = 0; i < grays.length; i++, p += 4) {
    let v = 255 - ((grays[i] - lo) * 255) / (hi - lo);
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    d[p] = d[p + 1] = d[p + 2] = v;
    d[p + 3] = 255;
  }
  cctx.putImageData(img, pad, pad);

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
  // Match 'LEVEL <num>' allowing Tesseract to misread '1' as 'I'/'L' or '0' as 'O' after LEVEL
  const afterLevel = /L[E3][VW][E3][LI1]\s*([0-9ILO]{1,2})/i.exec(txt);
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
  if (tail) {
    const lvl = parseInt(tail.replace(/[IL]/g, "1").replace(/O/g, "0"), 10);
    if (lvl >= 1 && lvl <= 12) return lvl;
  }
  return 0;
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
    if (s >= 0.32 && v >= 0.47) {
      const rad = (hue * Math.PI) / 180;
      sinSum += Math.sin(rad);
      cosSum += Math.cos(rad);
      count++;
    }
  }
  if (count < 80) return null;
  let meanDeg = (Math.atan2(sinSum / count, cosSum / count) * 180) / Math.PI;
  if (meanDeg < 0) meanDeg += 360;

  if (meanDeg >= 18 && meanDeg < 70) return "Drone";
  if (meanDeg >= 70 && meanDeg < 145) return "Combat";
  if (meanDeg >= 145 && meanDeg < 225) return "Shield";
  if (meanDeg >= 225 && meanDeg < 310) return "Miner";
  return "Weapon";
}

function findMintLevelSquares(ctx, imgW, imgH) {
  // Find solid bright mint-green level squares (e.g. '10', '9') at bottom-left of Storage Station cards
  const data = ctx.getImageData(0, 0, imgW, imgH).data;
  const mask = new Uint8Array(imgW * imgH);
  for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    if (g >= 185 && b >= 145 && r >= 120 && g >= r + 15) {
      mask[i] = 1;
    }
  }

  const visited = new Uint8Array(imgW * imgH);
  const squares = [];
  const stack = [];
  const minSide = Math.max(16, Math.round(imgW * 0.02));
  const maxSide = Math.max(60, Math.round(imgW * 0.09));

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

      const w = maxX - minX + 1;
      const h = maxY - minY + 1;
      const ratio = w / h;
      if (w >= minSide && w <= maxSide && h >= minSide && h <= maxSide && ratio >= 0.7 && ratio <= 1.4 && area >= w * h * 0.45) {
        squares.push({ x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1, w, h });
      }
    }
  }

  squares.sort((a, b) => Math.round(a.y0 / 40) - Math.round(b.y0 / 40) || a.x0 - b.x0);
  return squares;
}

async function readStorageSquareLevel(srcCanvas, sq, worker) {
  const bx0 = sq.x0 + 2;
  const by0 = sq.y0 + 2;
  const bx1 = sq.x1 - 2;
  const by1 = sq.y1 - 2;
  const cw = bx1 - bx0;
  const ch = by1 - by0;
  if (cw < 8 || ch < 8) return 0;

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
  // Bold black digits on bright mint (~200): stretch [60..175] -> [0..255]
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

async function readStorageCardBoost(srcCanvas, sq, worker) {
  const ls = (sq.w + sq.h) / 2;
  // Interior of the '+ 358%' pill above the card (trimmed inside the mint border)
  const x0 = Math.max(0, Math.round(sq.x0 + ls * 0.95));
  const x1 = Math.min(srcCanvas.width, Math.round(sq.x0 + ls * 4.25));
  const y0 = Math.max(0, Math.round(sq.y0 - ls * 8.65));
  const y1 = Math.min(srcCanvas.height, Math.round(sq.y0 - ls * 7.65));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 16 || ch < 10) return 0;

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
  // White text (~210) on dark pill interior (~45): invert [85..185] -> [255..0]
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
  return val;
}

async function parseStorageStation(srcCanvas, ctx, boxes, templates, worker, includeDebug, filename) {
  // Anchor directly on the bright mint-green level squares (immune to full-page OCR missing bordered pills)
  const squares = findMintLevelSquares(ctx, srcCanvas.width, srcCanvas.height);
  const detections = [];

  for (const sq of squares) {
    const ls = (sq.w + sq.h) / 2;

    // 1. Classify artifact type from glowing hexagon above-right of the level square
    const hx0 = sq.x0 + ls * 0.55;
    const hx1 = sq.x0 + ls * 4.55;
    const hy0 = sq.y0 - ls * 5.6;
    const hy1 = sq.y0 - ls * 1.6;
    const artType = classifyHexagonArtifactType(ctx, srcCanvas.width, srcCanvas.height, hx0, hy0, hx1, hy1);
    if (!artType) continue;

    // 2. Read level directly from the mint-green square
    const level = await readStorageSquareLevel(srcCanvas, sq, worker);

    // 3. Read boost % from the bordered pill directly above the hexagon
    const boostPct = await readStorageCardBoost(srcCanvas, sq, worker);

    // 4. Check upper-right corner of card for Light or Dark QS tech badge
    let qsPolarity = null;
    let qsTech = null;
    let qsScore = null;
    let qsBadgeBbox = null;

    const qx0 = sq.x0 + ls * 3.2;
    const qx1 = sq.x0 + ls * 5.4;
    const qy0 = sq.y0 - ls * 7.4;
    const qy1 = sq.y0 - ls * 5.0;
    const found = tightenBadgeBox(ctx, srcCanvas.width, srcCanvas.height, qx0, qy0, qx1, qy1);
    if (found) {
      qsBadgeBbox = found.bbox;
      qsPolarity = found.polarity;
      const match = matchQsTech(found.gray, found.w, found.h, qsPolarity, templates, artType);
      qsScore = Number(match.score.toFixed(3));
      qsTech = match.name || "Unknown";
    }

    const cardX0 = Math.max(0, Math.round(sq.x0 - ls * 0.35));
    const cardY0 = Math.max(0, Math.round(sq.y0 - ls * 8.9));
    const cardX1 = Math.min(srcCanvas.width, Math.round(sq.x0 + ls * 5.2));
    const cardY1 = Math.min(srcCanvas.height, Math.round(sq.y1 + ls * 0.4));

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
    planet: "Artifact Storage Station",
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
  const boxes = extractOcrBoxes(ocrResult);

  // Detect Artifact Storage Station screen (card grid layout)
  const fullUpper = boxes.map((b) => b.text.toUpperCase()).join(" ");
  if (
    (fullUpper.includes("STORAGE") && fullUpper.includes("STATION")) ||
    fullUpper.includes("STORED ARTIFACTS") ||
    fullUpper.includes("STOREDARTIFACTS")
  ) {
    return parseStorageStation(srcCanvas, ctx, boxes, templates, worker, includeDebug, file.name);
  }

  const planet = extractPlanetName(boxes);

  // 1. Anchor on '<TYPE> ARTIFACT' lines
  const anchors = [];
  for (const b of boxes) {
    if (b.isWord) continue;
    const m = ARTIFACT_TYPE_RE.exec(b.text);
    if (m) {
      anchors.push({ box: b, type: capitalize(m[1]) });
    }
  }
  anchors.sort((a, b) => a.box.y0 - b.box.y0);

  if (!anchors.length) {
    return {
      filename: file.name,
      planet,
      count: 0,
      artifacts: [],
      debugImage: includeDebug ? srcCanvas.toDataURL("image/jpeg", 0.84) : null,
    };
  }

  let rowStep;
  if (anchors.length >= 2) {
    const diffs = [];
    for (let i = 0; i < anchors.length - 1; i++) {
      diffs.push(anchors[i + 1].box.y0 - anchors[i].box.y0);
    }
    diffs.sort((a, b) => a - b);
    rowStep = diffs[Math.floor(diffs.length / 2)];
  } else {
    rowStep = anchors[0].box.h * 5.2;
  }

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
    // Fallback: use the large, bright '<N> tons' line on the same row if LEVEL OCR still missed
    if (level === 0) {
      const tonsCands = boxes.filter(
        (b) =>
          !b.isWord &&
          b.y0 >= anchor.y0 &&
          b.cy <= rowBot &&
          Math.abs(b.x0 - anchor.x0) <= rowStep * 0.6 &&
          TONS_RE.test(b.text)
      );
      if (tonsCands.length) {
        const tm = TONS_RE.exec(tonsCands[0].text);
        if (tm) {
          const tons = parseInt(tm[1], 10);
          if (TONS_TO_LEVEL[tons]) level = TONS_TO_LEVEL[tons];
        }
      }
    }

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
  const items = Array.from(map.values());
  items.sort((a, b) => {
    if (a.level !== b.level) return b.level - a.level;
    const qa = a.qs_polarity ? 0 : 1;
    const qb = b.qs_polarity ? 0 : 1;
    if (qa !== qb) return qa - qb;
    if (a.boost_pct !== b.boost_pct) return b.boost_pct - a.boost_pct;
    const ta = TYPE_ORDER[a.type] ?? 99;
    const tb = TYPE_ORDER[b.type] ?? 99;
    if (ta !== tb) return ta - tb;
    return `${a.qs_polarity || ""}:${a.qs_tech || ""}`.localeCompare(`${b.qs_polarity || ""}:${b.qs_tech || ""}`);
  });
  return items;
}

const TYPE_EMOJI = {
  Weapon: "🔴",
  Shield: "🔵",
  Combat: "🟢",
  Drone: "🟡",
  Miner: "🟣",
  Trade: "📦",
  Support: "🟢",
  Transport: "📦",
};

function formatCompactItem(item) {
  const details = [];
  if (item.boost_pct > 0) details.push(`+${item.boost_pct}%`);
  if (item.qs_polarity) {
    const tech = item.qs_tech ? `: ${item.qs_tech}` : "";
    details.push(`${item.qs_polarity} QS${tech}`);
  }
  const d = details.length ? ` (${details.join(", ")})` : "";
  return `${item.qty}x ${item.type}${d}`;
}

function formatScannableLine(item) {
  const emoji = TYPE_EMOJI[item.type] || "▫️";
  const boost = item.boost_pct > 0 ? ` \`+${item.boost_pct}%\`` : "";
  let qs = "";
  if (item.qs_polarity) {
    const moon = item.qs_polarity === "Light" ? "🌕" : "🌑";
    const tech = item.qs_tech ? ` **${item.qs_tech}**` : "";
    qs = ` — ${moon} ${item.qs_polarity}${tech}`;
  }
  return `• ${item.qty}× ${emoji} **${item.type}**${boost}${qs}`;
}

export function formatDiscordMessage(aggregated, { style = "scannable", want = "", ign = "", note = "" } = {}) {
  const total = aggregated.reduce((acc, it) => acc + it.qty, 0);
  if (total === 0) return "No artifacts detected.";

  const ignClean = ign.trim();
  const wantClean = want.trim();
  const noteClean = note.trim();

  if (style === "table") {
    const rows = aggregated.map((it) => [
      it.level > 0 ? String(it.level) : "-",
      `${it.qty}x`,
      it.type,
      it.boost_pct > 0 ? `+${it.boost_pct}%` : "-",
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
    if (wantClean) lines.push(`**WTB:** ${wantClean}`);
    if (noteClean) lines.push(noteClean);
    return lines.join("\n");
  }

  const byLevel = new Map();
  for (const it of aggregated) {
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
      lines.push(`• **${label}:** ${items.map(formatCompactItem).join(", ")}`);
    }
    if (wantClean) lines.push(`**[WTB]** ${wantClean}`);
    if (noteClean) lines.push(noteClean);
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
    for (const it of items) lines.push(formatScannableLine(it));
  }
  if (wantClean || noteClean) lines.push("");
  if (wantClean) lines.push(`**WTB:** ${wantClean}`);
  if (noteClean) lines.push(noteClean);
  return lines.join("\n");
}
