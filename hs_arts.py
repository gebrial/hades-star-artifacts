#!/usr/bin/env python3
"""
Hades' Star: Dark Nebula — Artifact Scanner & Discord Trade Message Generator.

Reads Shipments screenshots (Android or Steam) using RapidOCR + OpenCV to extract:
  - Planet name (e.g. "1a - Arrakis")
  - Artifact type (Miner, Combat, Drone, Shield, Weapon, etc.)
  - Artifact level (e.g. Level 9, 10, 11)
  - Boost percentage (e.g. +258%, +358%, +360%)
  - QS boost presence & polarity (Light vs Dark QS tech)
  - Specific QS boosted tech (cross-polarity silhouette match against qs_icons/)

Usage:
  Scan screenshots:
    python hs_arts.py scan samples/ --want "Lvl 11 Weapon" --debug-dir debug_out -v

  Live capture planets on Steam:
    python hs_arts.py capture --want "Lvl 11 Weapon"

  Label an unknown QS tech badge saved in qs_icons/unknown/:
    python hs_arts.py label-badge qs_icons/unknown/qs_dark_1.png "Remote Repair"

  Interactively crop a QS tech badge from any screenshot (e.g. Research Station):
    python hs_arts.py crop-qs samples/23306_research_station.png
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Sequence

import cv2
import numpy as np

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".bmp", ".webp"}

ARTIFACT_TYPES = "MINER|COMBAT|DRONE|SHIELD|WEAPON|TRADE|SUPPORT|TRANSPORT"
ARTIFACT_TYPE_PATTERN = re.compile(rf"\b({ARTIFACT_TYPES})\s*ARTIFACT\b", re.IGNORECASE)
SPLIT_ARTIFACT_TYPE_PATTERN = re.compile(rf"({ARTIFACT_TYPES})", re.IGNORECASE)
ARTIFACT_LABEL_PATTERN = re.compile(r"ARTI\s*FACT\b", re.IGNORECASE)
LEVEL_PATTERN = re.compile(r"\bLEVEL\s*(\d{1,2})\b", re.IGNORECASE)
BOOST_PATTERN = re.compile(r"(\d{2,4})\s*%")
TONS_PATTERN = re.compile(r"\b(\d{1,3})\s*tons?\b", re.IGNORECASE)

# Official Hades' Star: Dark Nebula artifact weight (tons) -> possible level(s) from HadesSpace artifacts.md
TONS_TO_LEVELS: dict[int, tuple[int, ...]] = {
    1: (1,),
    2: (2, 3),
    3: (4,),
    4: (5,),
    5: (6,),
    6: (7,),
    7: (8,),
    8: (9,),
    20: (10,),
    40: (11,),
    50: (12,),
}


def resolve_shipment_level(ocr_level: int, tons: int) -> int:
    """Multi-factor level check: cross-check OCR level against '<N> tons' weight."""
    valid_ocr = ocr_level if 1 <= ocr_level <= 12 else 0
    tons_levels = TONS_TO_LEVELS.get(tons)
    if tons_levels:
        if valid_ocr and valid_ocr in tons_levels:
            return valid_ocr
        if len(tons_levels) == 1:
            return tons_levels[0]
        return valid_ocr
    return valid_ocr

TYPE_ORDER = {
    "Weapon": 0,
    "Shield": 1,
    "Combat": 2,
    "Drone": 3,
    "Miner": 4,
    "Trade": 5,
    "Support": 6,
    "Transport": 7,
}


@dataclass(frozen=True)
class OcrBox:
    x0: int
    y0: int
    x1: int
    y1: int
    text: str
    score: float

    @property
    def cx(self) -> float:
        return (self.x0 + self.x1) / 2.0

    @property
    def cy(self) -> float:
        return (self.y0 + self.y1) / 2.0

    @property
    def w(self) -> int:
        return max(1, self.x1 - self.x0)

    @property
    def h(self) -> int:
        return max(1, self.y1 - self.y0)


@dataclass(frozen=True)
class ArtifactKey:
    artifact_type: str  # e.g. "Miner", "Drone", "Weapon"
    level: int
    boost_pct: int  # e.g. 258, 358, 360
    qs_polarity: str | None  # "Light", "Dark", or None
    qs_tech: str | None  # e.g. "Omega Shield", "Unknown #1", or None

    def sort_key(self) -> tuple[int, int, int, int, str, str]:
        return (
            -self.level,
            0 if self.qs_polarity else 1,
            -self.boost_pct,
            TYPE_ORDER.get(self.artifact_type, 99),
            self.artifact_type,
            f"{self.qs_polarity or ''}:{self.qs_tech or ''}",
        )


@dataclass
class DetectedArtifact:
    artifact: ArtifactKey
    planet: str | None
    row_bbox: tuple[int, int, int, int]
    boost_bbox: tuple[int, int, int, int] | None
    qs_badge_bbox: tuple[int, int, int, int] | None
    qs_match_score: float | None = None
    unknown_badge_path: str | None = None


@dataclass
class QsIconTemplate:
    name: str
    display_name: str
    path: Path
    silhouette: np.ndarray  # 32x32 float32 normalized foreground [0..1]
    artifact_type: str | None = None
    qs_enabled: bool = False


# ---------------------------------------------------------------------------
# Image I/O (Unicode-safe on Windows)
# ---------------------------------------------------------------------------

def read_image_bgr(path: Path) -> np.ndarray:
    data = np.fromfile(str(path), dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError(f"Could not read image: {path}")
    return img


def write_image_bgr(path: Path, img: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    ext = path.suffix.lower() or ".png"
    ok, buf = cv2.imencode(ext, img)
    if not ok:
        raise ValueError(f"Could not encode image to {path}")
    buf.tofile(str(path))


# ---------------------------------------------------------------------------
# QS Badge Polarity & Cross-Polarity Silhouette Matching
# ---------------------------------------------------------------------------

def _normalize_foreground_canvas(fg: np.ndarray) -> np.ndarray:
    """Tight-crop foreground strokes and center-pad into a 32x32 square canvas."""
    ys, xs = np.where(fg > 0.20)
    if len(xs) > 0:
        fg = fg[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    h, w = fg.shape
    side = max(h, w, 1)
    pad = int(round(side * 0.15))
    canvas = np.zeros((side + 2 * pad, side + 2 * pad), dtype=np.float32)
    y0 = pad + (side - h) // 2
    x0 = pad + (side - w) // 2
    canvas[y0 : y0 + h, x0 : x0 + w] = fg
    return cv2.resize(canvas, (32, 32), interpolation=cv2.INTER_AREA)


def badge_to_silhouette(bgr: np.ndarray, is_light: bool) -> np.ndarray:
    """
    Convert a cropped in-game QS badge (Light or Dark) into a polarity-invariant 32x32
    foreground silhouette so one template matches BOTH Light and Dark versions.
    """
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    h, w = gray.shape
    pad = max(2, min(h, w) // 8)
    if h > pad * 2 + 4 and w > pad * 2 + 4:
        gray = gray[pad:-pad, pad:-pad]

    if is_light:
        # Dark icon on white rounded square -> invert so icon is bright
        fg = 255.0 - gray
        fg = np.maximum(0.0, fg - np.percentile(fg, 20))
    else:
        # Bright/colored icon on black rounded square
        fg = np.maximum(0.0, gray - np.percentile(gray, 25))

    mx = float(fg.max())
    if mx > 1e-3:
        fg = fg / mx
    return _normalize_foreground_canvas(fg)


def icon_file_to_silhouette(path: Path) -> np.ndarray:
    """Load an icon PNG (supports transparent RGBA HadesSpace icons and cropped badges)."""
    data = np.fromfile(str(path), dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ValueError(f"Could not read icon: {path}")
    if img.ndim == 3 and img.shape[2] == 4:
        alpha = img[:, :, 3].astype(np.float32) / 255.0
        gray = cv2.cvtColor(img[:, :, :3], cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0
        fg = alpha * np.maximum(gray, 0.5)
        return _normalize_foreground_canvas(fg)
    bgr = img if img.ndim == 3 else cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    pol = infer_badge_polarity(bgr)
    is_light = pol == "Light"
    if path.stem.lower().endswith("_light"):
        is_light = True
    elif path.stem.lower().endswith("_dark"):
        is_light = False
    return badge_to_silhouette(bgr, is_light=is_light)


def infer_badge_polarity(bgr: np.ndarray) -> str | None:
    """
    Classify a candidate QS badge patch as 'Light', 'Dark', or None (empty panel).
      - Empty dark-grey UI panel: very flat (std < 5.0, mean < 120)
      - Light QS badge: white rounded-square background (mean >= 120)
      - Dark QS badge: black rounded-square background with icon inside (std >= 5.0, mean < 120, p15 < 24)
    """
    if bgr.size == 0:
        return None
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    mean_val = float(gray.mean())
    std_val = float(gray.std())
    p15 = float(np.percentile(gray, 15))
    p85 = float(np.percentile(gray, 85))

    if mean_val >= 120.0 and p85 >= 180.0:
        return "Light"
    if std_val >= 5.0 and p15 <= 24.0:
        return "Dark"
    return None


def tighten_badge_box(
    img: np.ndarray,
    search_box: tuple[int, int, int, int],
) -> tuple[tuple[int, int, int, int], str] | None:
    """
    Locate and tightly crop a Light or Dark QS rounded-square badge inside search_box.
    Returns ((x0, y0, x1, y1), polarity) or None if no QS badge is present.
    """
    sx0, sy0, sx1, sy1 = search_box
    img_h, img_w = img.shape[:2]
    sx0 = max(0, min(sx0, img_w - 1))
    sy0 = max(0, min(sy0, img_h - 1))
    sx1 = max(sx0 + 1, min(sx1, img_w))
    sy1 = max(sy0 + 1, min(sy1, img_h))

    sub = img[sy0:sy1, sx0:sx1]
    if sub.shape[0] < 12 or sub.shape[1] < 12:
        return None

    gray = cv2.cvtColor(sub, cv2.COLOR_BGR2GRAY)
    sh, sw = gray.shape

    # 1. Check for Light QS badge (bright white rounded square)
    light_mask = (gray >= 205).astype(np.uint8)
    ys, xs = np.where(light_mask > 0)
    if len(xs) >= (sh * sw) * 0.12:
        bx0, bx1 = int(xs.min()), int(xs.max()) + 1
        by0, by1 = int(ys.min()), int(ys.max()) + 1
        bw, bh = bx1 - bx0, by1 - by0
        if bw >= 14 and bh >= 14 and 0.65 <= (bw / bh) <= 1.55:
            patch = sub[by0:by1, bx0:bx1]
            if infer_badge_polarity(patch) == "Light":
                return (sx0 + bx0, sy0 + by0, sx0 + bx1, sy0 + by1), "Light"

    # 2. Check for Dark QS badge (black rounded square darker than surrounding panel)
    dark_mask = (gray <= 22).astype(np.uint8)
    ys, xs = np.where(dark_mask > 0)
    if len(xs) >= (sh * sw) * 0.12:
        bx0, bx1 = int(xs.min()), int(xs.max()) + 1
        by0, by1 = int(ys.min()), int(ys.max()) + 1
        bw, bh = bx1 - bx0, by1 - by0
        if bw >= 14 and bh >= 14 and 0.65 <= (bw / bh) <= 1.55:
            patch = sub[by0:by1, bx0:bx1]
            if infer_badge_polarity(patch) == "Dark":
                return (sx0 + bx0, sy0 + by0, sx0 + bx1, sy0 + by1), "Dark"

    return None


def pretty_tech_name(stem: str) -> str:
    cleaned = re.sub(r"[_-](light|dark|v\d+|\d+)$", "", stem, flags=re.IGNORECASE)
    cleaned = cleaned.replace("_", " ").replace("-", " ").strip()
    return " ".join(w.capitalize() for w in cleaned.split()) or stem


def load_qs_icons(icons_dir: Path) -> list[QsIconTemplate]:
    """Load QS tech icon templates from manifest.json + any extra PNGs in icons_dir."""
    if not icons_dir.exists():
        return []

    templates: list[QsIconTemplate] = []
    loaded_files: set[str] = set()

    manifest_path = icons_dir / "manifest.json"
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for entry in manifest.get("modules", []):
            icon_file = entry.get("icon")
            if not icon_file:
                continue
            path = icons_dir / icon_file
            if not path.is_file():
                continue
            loaded_files.add(path.name.lower())
            templates.append(
                QsIconTemplate(
                    name=entry.get("id") or path.stem,
                    display_name=entry.get("name") or pretty_tech_name(path.stem),
                    path=path,
                    silhouette=icon_file_to_silhouette(path),
                    artifact_type=entry.get("artifact_type") or None,
                    qs_enabled=bool(entry.get("light_qs") or entry.get("dark_qs")),
                )
            )

    for path in sorted(icons_dir.iterdir()):
        if not path.is_file() or path.suffix.lower() not in IMAGE_EXTENSIONS:
            continue
        if path.name.lower() in loaded_files:
            continue
        templates.append(
            QsIconTemplate(
                name=path.stem,
                display_name=pretty_tech_name(path.stem),
                path=path,
                silhouette=icon_file_to_silhouette(path),
                artifact_type=None,
                qs_enabled=True,
            )
        )
    return templates


def match_qs_tech(
    badge_bgr: np.ndarray,
    polarity: str,
    templates: Sequence[QsIconTemplate],
    threshold: float = 0.45,
    artifact_type: str | None = None,
) -> tuple[str | None, float]:
    """Match a cropped QS badge against known tech silhouettes."""
    if not templates:
        return None, 0.0
    sil = badge_to_silhouette(badge_bgr, is_light=(polarity == "Light"))
    best_name: str | None = None
    best_raw = -1.0
    best_rank = -1.0
    for tmpl in templates:
        raw = float(cv2.matchTemplate(sil, tmpl.silhouette, cv2.TM_CCOEFF_NORMED)[0, 0])
        if raw < threshold:
            continue
        bonus = 0.0
        if tmpl.qs_enabled:
            bonus += 0.06
        if artifact_type and tmpl.artifact_type and tmpl.artifact_type.lower() == artifact_type.lower():
            bonus += 0.06
        rank = raw + bonus
        if rank > best_rank:
            best_rank = rank
            best_raw = raw
            best_name = tmpl.display_name
    if best_name is not None:
        return best_name, best_raw
    return None, 0.0


# ---------------------------------------------------------------------------
# OCR & Shipments Row Parser
# ---------------------------------------------------------------------------

_OCR_ENGINE = None


def get_ocr_engine():
    global _OCR_ENGINE
    if _OCR_ENGINE is None:
        from rapidocr_onnxruntime import RapidOCR
        _OCR_ENGINE = RapidOCR()
    return _OCR_ENGINE


def run_ocr(img_bgr: np.ndarray) -> list[OcrBox]:
    ocr = get_ocr_engine()
    res, _ = ocr(img_bgr)
    boxes: list[OcrBox] = []
    for poly, text, score in (res or []):
        xs = [p[0] for p in poly]
        ys = [p[1] for p in poly]
        boxes.append(
            OcrBox(
                x0=int(round(min(xs))),
                y0=int(round(min(ys))),
                x1=int(round(max(xs))),
                y1=int(round(max(ys))),
                text=str(text).strip(),
                score=float(score),
            )
        )
    return boxes


def extract_planet_name(boxes: Sequence[OcrBox]) -> str | None:
    """Find the planet name located right below the 'SHIPMENTS' header."""
    shipments_box = next((b for b in boxes if b.text.upper() == "SHIPMENTS"), None)
    if shipments_box is None:
        return None

    candidates = [
        b
        for b in boxes
        if shipments_box.y1 - 5 <= b.y0 <= shipments_box.y1 + shipments_box.h * 2.5
        and b.text.upper() not in {"SHIPMENT", "DESTINATION", "REWARD"}
        and not re.match(r"^\d+/\d+$", b.text)
    ]
    if not candidates:
        return None
    # Closest horizontally to the SHIPMENTS header center
    best = min(candidates, key=lambda b: abs(b.cx - shipments_box.cx))
    return best.text


def classify_hexagon_artifact_type(bgr_patch: np.ndarray) -> str | None:
    """Classify artifact type from the glowing hexagon's circular mean HSV hue."""
    if bgr_patch.size == 0:
        return None
    hsv = cv2.cvtColor(bgr_patch, cv2.COLOR_BGR2HSV)
    min_saturation = 61 if bgr_patch.shape[1] < 48 else 80
    mask = (hsv[:, :, 1] >= min_saturation) & (hsv[:, :, 2] >= 120)
    if int(mask.sum()) < min(80, max(22, mask.size * 0.025)):
        return None
    h_deg = hsv[:, :, 0][mask].astype(np.float32) * 2.0
    ang = np.deg2rad(h_deg)
    mean_deg = float(np.rad2deg(np.arctan2(np.sin(ang).mean(), np.cos(ang).mean()))) % 360.0
    if 18.0 <= mean_deg < 70.0:
        return "Drone"
    if 70.0 <= mean_deg < 145.0:
        return "Combat"
    if 145.0 <= mean_deg < 225.0:
        return "Shield"
    if 225.0 <= mean_deg < 310.0:
        return "Miner"
    return "Weapon"


def infer_high_level_from_hex_ring(
    img_bgr: np.ndarray, pill_cx: float, pill_y1: float, pw: float, *, raised_ring: bool = False
) -> int:
    """Fallback when the bottom mint level square is scrolled off behind Deposited Hydrogen."""
    img_h, img_w = img_bgr.shape[:2]
    small_pill = pw < 65
    center_offset = 0.94 if small_pill else 0.90
    cy = pill_y1 + pw * (0.615 if raised_ring else center_offset)
    r_orb = pw * 0.30
    half = max(3, int(round(pw * 0.10)))

    def bright_count(deg: float) -> int:
        rad = np.deg2rad(deg - 90.0)
        ox = int(round(pill_cx + r_orb * np.cos(rad)))
        oy = int(round(cy + r_orb * np.sin(rad)))
        x0, y0 = max(0, ox - half), max(0, oy - half)
        x1, y1 = min(img_w, ox + half + 1), min(img_h, oy + half + 1)
        if x1 <= x0 or y1 <= y0:
            return 0
        patch = img_bgr[y0:y1, x0:x1]
        return int((patch.max(axis=2) >= 220).sum())

    # On the small desktop cards, center the side samples on the lower diagonal orbs.
    v12 = bright_count(0)
    v4 = bright_count(135 if small_pill else 120)
    v6 = bright_count(180)
    v8 = bright_count(225 if small_pill else 240)
    patch_area = (half * 2 + 1) * (half * 2 + 1)
    if (v12 + v4 + v6 + v8) / max(1, patch_area * 4) < 0.14:
        return 0
    if raised_ring and min(v12, v4, v8) < patch_area * 0.14:
        return 0
    if v6 < 0.78 * min(v4, v8):
        return 11
    if v12 >= 0.62 * v6:
        return 10
    return 9


def find_storage_boost_pills(img_bgr: np.ndarray) -> list[tuple[int, int, int, int]]:
    """Find hollow mint-green bordered '+ NNN%' pills in Storage Station screenshots."""
    img_h, img_w = img_bgr.shape[:2]
    b, g, r = img_bgr[:, :, 0].astype(int), img_bgr[:, :, 1].astype(int), img_bgr[:, :, 2].astype(int)
    mask = ((g >= 145) & (b >= 115) & (g >= r + 15)).astype(np.uint8)
    mask = cv2.dilate(mask, np.ones((3, 3), np.uint8), iterations=1)
    num, _, stats, _ = cv2.connectedComponentsWithStats(mask)

    min_dim = min(img_w, img_h)
    min_w, max_w = 28, max(200, int(round(min_dim * 0.30)))
    min_h, max_h = 13, max(90, int(round(min_dim * 0.12)))

    pills: list[tuple[int, int, int, int]] = []
    for i in range(1, num):
        x, y, w, h, area = (int(stats[i, j]) for j in range(5))
        ratio = w / max(h, 1)
        max_fill = 0.76 if w < 48 else 0.65
        if min_w <= w <= max_w and min_h <= h <= max_h and 1.6 <= ratio <= 3.3 and area < w * h * max_fill:
            pills.append((x, y, x + w, y + h))
    pills.sort(key=lambda p: (round(p[1] / 40), p[0]))
    return pills


def read_storage_card_level(img_bgr: np.ndarray, pill_x0: float, pill_y1: float, pw: float) -> int:
    """Read the bold black level digit inside the bright mint-green square at bottom-left of a Storage card."""
    img_h, img_w = img_bgr.shape[:2]
    sx0 = max(0, int(round(pill_x0 - pw * 0.30)))
    sx1 = min(img_w, int(round(pill_x0 + pw * 0.28)))
    sy0 = max(0, int(round(pill_y1 + pw * 1.65)))
    sy1 = min(img_h, int(round(pill_y1 + pw * 2.35)))
    sub = img_bgr[sy0:sy1, sx0:sx1]
    if sub.shape[0] < 12 or sub.shape[1] < 12:
        return 0

    b, g, r = sub[:, :, 0].astype(int), sub[:, :, 1].astype(int), sub[:, :, 2].astype(int)
    mask = (g >= 185) & (b >= 145) & (r >= 120) & (g >= r + 15)
    ys, xs = np.where(mask)
    min_side = max(8, round(pw * 0.12))
    if len(xs) < min_side * min_side * 0.65:
        return 0
    bw, bh = int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1)
    if not (min_side <= bw <= pw * 0.32 and min_side <= bh <= pw * 0.32 and 0.7 <= bw / bh <= 1.4):
        return 0
    bx0 = sx0 + int(xs.min()) + 2
    by0 = sy0 + int(ys.min()) + 2
    bx1 = sx0 + int(xs.max()) - 1
    by1 = sy0 + int(ys.max()) - 1
    if bx1 - bx0 < 6 or by1 - by0 < 6:
        return 0

    patch = img_bgr[by0:by1, bx0:bx1]
    scaled = cv2.resize(patch, (patch.shape[1] * 3, patch.shape[0] * 3), interpolation=cv2.INTER_CUBIC)
    padded = cv2.copyMakeBorder(scaled, 20, 20, 20, 20, cv2.BORDER_CONSTANT, value=(210, 235, 195))
    ocr = get_ocr_engine()
    res, _ = ocr(padded, use_cls=False)
    for poly, txt, _ in (res or []):
        digits = re.sub(r"\D+", "", str(txt))
        if digits:
            lvl = int(digits)
            if 1 <= lvl <= 12:
                return lvl
    return 0


def read_storage_card_boost_from_pill(img_bgr: np.ndarray, px0: int, py0: int, px1: int, py1: int) -> int:
    """Cropped RapidOCR fallback for reading '+ NNN%' inside a Storage Station pill."""
    img_h, img_w = img_bgr.shape[:2]
    pw, ph = px1 - px0, py1 - py0
    x0 = max(0, int(round(px0 + pw * 0.06)))
    x1 = min(img_w, int(round(px1 - pw * 0.04)))
    y0 = max(0, int(round(py0 + ph * 0.14)))
    y1 = min(img_h, int(round(py1 - ph * 0.14)))
    if x1 - x0 < 12 or y1 - y0 < 8:
        return 0
    patch = img_bgr[y0:y1, x0:x1]
    scaled = cv2.resize(patch, (patch.shape[1] * 2, patch.shape[0] * 2), interpolation=cv2.INTER_CUBIC)
    padded = cv2.copyMakeBorder(scaled, 16, 16, 16, 16, cv2.BORDER_CONSTANT, value=(35, 35, 35))
    ocr = get_ocr_engine()
    res, _ = ocr(padded, use_cls=False)
    for _, txt, _ in (res or []):
        m = BOOST_PATTERN.search(str(txt)) or re.search(r"(\d{2,4})", str(txt))
        if m:
            return int(m.group(1))
    return 0


def parse_storage_station(
    img_bgr: np.ndarray,
    boxes: Sequence[OcrBox],
    qs_templates: Sequence[QsIconTemplate],
    *,
    station_name: str = "Artifact Storage Station",
    qs_threshold: float = 0.45,
    unknown_dir: Path | None = None,
    unknown_cache: list[tuple[str, np.ndarray, Path]] | None = None,
) -> tuple[str | None, list[DetectedArtifact]]:
    """Parse the shared card grid in an Artifact Storage Station or Artifact Container."""
    img_h, img_w = img_bgr.shape[:2]
    # Merge visual mint-bordered pills with any non-overlapping OCR '%' pills
    pill_rects: list[tuple[int, int, int, int]] = list(find_storage_boost_pills(img_bgr))
    for b in boxes:
        if not BOOST_PATTERN.search(b.text):
            continue
        overlaps = any(
            abs((px0 + px1) / 2.0 - b.cx) < max((px1 - px0) * 0.6, 35)
            and abs((py0 + py1) / 2.0 - b.cy) < max((py1 - py0) * 0.8, 25)
            for px0, py0, px1, py1 in pill_rects
        )
        if not overlaps:
            pill_rects.append((b.x0, b.y0, b.x1, b.y1))
    pill_rects.sort(key=lambda p: (round(p[1] / 40), p[0]))

    results: list[DetectedArtifact] = []
    if unknown_cache is None:
        unknown_cache = []

    for px0, py0, px1, py1 in pill_rects:
        pw = max(float(px1 - px0), float(py1 - py0) * 2.0)
        pill_cx = (px0 + px1) / 2.0

        # Read boost % from matching OCR box overlapping this pill, with cropped OCR fallback
        boost_pct = 0
        for ob in boxes:
            if px0 - 15 <= ob.cx <= px1 + 15 and py0 - 10 <= ob.cy <= py1 + 10:
                m = BOOST_PATTERN.search(ob.text)
                if m:
                    boost_pct = int(m.group(1))
                    break
        if boost_pct == 0:
            boost_pct = read_storage_card_boost_from_pill(img_bgr, px0, py0, px1, py1)

        hx0 = max(0, int(round(pill_cx - pw * 0.50)))
        hx1 = min(img_w, int(round(pill_cx + pw * 0.50)))
        hy0 = max(0, int(round(py1 + pw * 0.38)))
        hy1 = min(img_h, int(round(py1 + pw * 1.42)))
        art_type = classify_hexagon_artifact_type(img_bgr[hy0:hy1, hx0:hx1])
        if not art_type:
            continue

        # Check existing OCR boxes first for the level badge, then cropped badge OCR, then hex ring fallback
        level = 0
        lx0, lx1 = px0 - pw * 0.28, px0 + pw * 0.30
        ly0, ly1 = py1 + pw * 1.65, py1 + pw * 2.40
        for ob in boxes:
            if lx0 <= ob.cx <= lx1 and ly0 <= ob.cy <= ly1 and re.fullmatch(r"\d{1,2}", ob.text):
                val = int(ob.text)
                if 1 <= val <= 12:
                    level = val
                    break
        if level == 0:
            level = read_storage_card_level(img_bgr, float(px0), float(py1), pw)
        if level == 0:
            level = infer_high_level_from_hex_ring(img_bgr, pill_cx, float(py1), pw)
        raised_ring = False
        if level == 0 and boost_pct:
            level = infer_high_level_from_hex_ring(img_bgr, pill_cx, float(py1), pw, raised_ring=True)
            raised_ring = level > 0
        if not boost_pct and (px1 - px0 < 48 or not level):
            continue

        qs_polarity: str | None = None
        qs_tech: str | None = None
        qs_badge_bbox: tuple[int, int, int, int] | None = None
        qs_score: float | None = None

        qx0 = int(round(px1 - pw * 0.34))
        qx1 = int(round(px1 + pw * 0.25))
        qy0 = int(round(py1 - (pw * 0.16 if raised_ring else (py1 - py0) * 0.08)))
        qy1 = int(round(py1 + pw * (0.38 if raised_ring else 0.58)))
        found = tighten_badge_box(img_bgr, (qx0, qy0, qx1, qy1))
        if found is not None:
            qs_badge_bbox, qs_polarity = found
            bx0, by0, bx1, by1 = qs_badge_bbox
            matched_name, score = match_qs_tech(
                img_bgr[by0:by1, bx0:bx1],
                qs_polarity,
                qs_templates,
                threshold=qs_threshold,
                artifact_type=art_type,
            )
            qs_score = score
            qs_tech = matched_name or "Unknown"

        card_bbox = (
            max(0, int(round(px0 - pw * 0.22))),
            max(0, int(round(py0 - 4))),
            min(img_w, int(round(px1 + pw * 0.22))),
            min(img_h, int(round(py1 + pw * 2.25))),
        )
        results.append(
            DetectedArtifact(
                artifact=ArtifactKey(
                    artifact_type=art_type,
                    level=level,
                    boost_pct=boost_pct,
                    qs_polarity=qs_polarity,
                    qs_tech=qs_tech,
                ),
                planet=station_name,
                row_bbox=card_bbox,
                boost_bbox=(px0, py0, px1, py1),
                qs_badge_bbox=qs_badge_bbox,
                qs_match_score=qs_score,
            )
        )

    return station_name, results


def read_split_shipment_boost(
    img_bgr: np.ndarray, anchor: OcrBox, row_step: float
) -> OcrBox | None:
    # Stacked labels leave the boost pill below the artifact icon. Isolate the mint text.
    height, width = img_bgr.shape[:2]
    x0 = min(width, round(anchor.x0 + row_step * 2.2))
    x1 = min(width, round(anchor.x0 + row_step * 3.3))
    y0 = min(height, round(anchor.y0 + row_step * 0.55))
    y1 = min(height, round(anchor.y0 + row_step * 0.95))
    if x1 <= x0 or y1 <= y0:
        return None

    blue, green, red = cv2.split(img_bgr[y0:y1, x0:x1].astype(np.int16))
    mint = (
        (green > red + 20) & (blue > red + 8) & (green >= 115) & (green <= 202)
        & (blue - green <= 2) & (green - blue <= 28)
    )
    gray = np.where(mint, 255 - np.clip((green - 115) * 255 / 50, 0, 255), 255).astype(np.uint8)
    scale, padding = 3, 16
    scaled = cv2.resize(gray, None, fx=scale, fy=scale)
    padded = cv2.copyMakeBorder(scaled, padding, padding, padding, padding, cv2.BORDER_CONSTANT, value=255)
    for box in run_ocr(cv2.cvtColor(padded, cv2.COLOR_GRAY2BGR)):
        if BOOST_PATTERN.search(box.text):
            return OcrBox(
                x0 + round((box.x0 - padding) / scale),
                y0 + round((box.y0 - padding) / scale),
                x0 + round((box.x1 - padding) / scale),
                y0 + round((box.y1 - padding) / scale),
                box.text,
                box.score,
            )
    return None


def parse_shipments_screenshot(
    img_bgr: np.ndarray,
    qs_templates: Sequence[QsIconTemplate],
    *,
    qs_threshold: float = 0.45,
    unknown_dir: Path | None = None,
    unknown_cache: list[tuple[str, np.ndarray, Path]] | None = None,
) -> tuple[str | None, list[DetectedArtifact]]:
    """Parse all artifact rows from a Dark Nebula Shipments screenshot."""
    boxes = run_ocr(img_bgr)
    full_upper = " ".join(b.text.upper() for b in boxes)
    is_artifact_container = bool(re.search(r"\bARTIFACT\s*CONTAINER\b", full_upper))
    is_research_station = "RESEARCH" in full_upper and "STATION" in full_upper
    is_storage_station = (
        ("STORAGE" in full_upper and "STATION" in full_upper)
        or bool(re.search(r"STORED\s*ARTIFACTS", full_upper))
    )
    if is_artifact_container or (is_storage_station and not is_research_station):
        return parse_storage_station(
            img_bgr,
            boxes,
            qs_templates,
            station_name="Artifact Container" if is_artifact_container else "Artifact Storage Station",
            qs_threshold=qs_threshold,
            unknown_dir=unknown_dir,
            unknown_cache=unknown_cache,
        )

    planet = extract_planet_name(boxes)

    # The artifact type and label can appear on one line or on two stacked lines.
    anchors: list[tuple[OcrBox, str, float]] = []
    for b in boxes:
        m = ARTIFACT_TYPE_PATTERN.search(b.text)
        if m:
            anchors.append((b, m.group(1).capitalize(), 0))
            continue
        m = SPLIT_ARTIFACT_TYPE_PATTERN.fullmatch(b.text)
        if m:
            for label in boxes:
                if (
                    ARTIFACT_LABEL_PATTERN.match(label.text)
                    and 0 < label.y0 - b.y0 <= b.h * 2.5
                    and abs(label.x0 - b.x0) <= b.h
                ):
                    anchors.append((b, m.group(1).capitalize(), (label.y0 - b.y0) * 5.3))
                    break
    anchors.sort(key=lambda pair: pair[0].y0)

    if not anchors:
        if not is_research_station and find_storage_boost_pills(img_bgr):
            return parse_storage_station(
                img_bgr,
                boxes,
                qs_templates,
                qs_threshold=qs_threshold,
                unknown_dir=unknown_dir,
                unknown_cache=unknown_cache,
            )
        return planet, []

    # Estimate typical row height from spacing between consecutive anchors (or text height fallback)
    if len(anchors) >= 2:
        diffs = [anchors[i + 1][0].y0 - anchors[i][0].y0 for i in range(len(anchors) - 1)]
        row_step = float(np.median(diffs))
    else:
        row_step = anchors[0][2] or anchors[0][0].h * 5.2

    results: list[DetectedArtifact] = []
    if unknown_cache is None:
        unknown_cache = []

    for anchor_box, art_type, split_row_step in anchors:
        row_top = int(anchor_box.y0 - row_step * 0.15)
        row_bot = int(anchor_box.y0 + row_step * 0.90)

        # 2. Level: directly below anchor_box + multi-factor cross-check against '<N> tons'
        ocr_level = 0
        tons = 0
        left_row_boxes = [
            b
            for b in boxes
            if anchor_box.y0 <= b.y0 <= row_bot
            and abs(b.x0 - anchor_box.x0) <= anchor_box.w * 0.5
        ]
        for b in sorted(left_row_boxes, key=lambda x: x.y0):
            if ocr_level == 0 and b.y0 <= anchor_box.y1 + anchor_box.h * 1.8:
                m = LEVEL_PATTERN.search(b.text)
                if m:
                    ocr_level = int(m.group(1))
            if tons == 0:
                tm = TONS_PATTERN.search(b.text)
                if tm:
                    tons = int(tm.group(1))
        level = resolve_shipment_level(ocr_level, tons)

        # 3. Boost %: to the right of anchor_box within this row band
        boost_pct = 0
        boost_box: OcrBox | None = None
        boost_candidates = [
            b
            for b in boxes
            if b.x0 > anchor_box.x1
            and row_top <= b.cy <= row_bot
            and BOOST_PATTERN.search(b.text)
        ]
        if boost_candidates:
            boost_box = min(boost_candidates, key=lambda b: abs(b.cy - (anchor_box.y0 + row_step * 0.65)))
        elif split_row_step:
            boost_box = read_split_shipment_boost(img_bgr, anchor_box, row_step)
        if boost_box:
            m = BOOST_PATTERN.search(boost_box.text)
            if m:
                boost_pct = int(m.group(1))

        # 4. QS Boosted Tech Badge: located directly above the right side of the boost % pill
        qs_polarity: str | None = None
        qs_tech: str | None = None
        qs_badge_bbox: tuple[int, int, int, int] | None = None
        qs_score: float | None = None
        unknown_path_str: str | None = None

        if boost_box is not None:
            ph = float(boost_box.h)
            # Search window above the right half of the boost % pill (scale-invariant)
            sx0 = int(round(boost_box.x1 - ph * 1.25))
            sx1 = int(round(boost_box.x1 + ph * 0.45))
            sy0 = int(round(boost_box.y0 - ph * 1.95))
            sy1 = int(round(boost_box.y0 - ph * 0.15))

            found = tighten_badge_box(img_bgr, (sx0, sy0, sx1, sy1))
            if found is not None:
                qs_badge_bbox, qs_polarity = found
                bx0, by0, bx1, by1 = qs_badge_bbox
                badge_patch = img_bgr[by0:by1, bx0:bx1]

                matched_name, score = match_qs_tech(
                    badge_patch,
                    qs_polarity,
                    qs_templates,
                    threshold=qs_threshold,
                    artifact_type=art_type,
                )
                qs_score = score
                if matched_name is not None:
                    qs_tech = matched_name
                else:
                    # Deduplicate unknown QS icons across screenshots using cross-polarity silhouette
                    sil = badge_to_silhouette(badge_patch, is_light=(qs_polarity == "Light"))
                    reused_label: str | None = None
                    reused_path: Path | None = None
                    for u_label, u_sil, u_path in unknown_cache:
                        s = float(cv2.matchTemplate(sil, u_sil, cv2.TM_CCOEFF_NORMED)[0, 0])
                        if s >= qs_threshold:
                            reused_label = u_label
                            reused_path = u_path
                            break

                    if reused_label is not None:
                        qs_tech = reused_label
                        unknown_path_str = str(reused_path)
                    else:
                        u_dir = unknown_dir or (Path("qs_icons") / "unknown")
                        used_ids = {
                            int(m.group(1))
                            for lbl, _, _ in unknown_cache
                            if (m := re.search(r"#(\d+)$", lbl))
                        }
                        if u_dir.exists():
                            for p in u_dir.glob("unknown_*_*.png"):
                                m = re.match(r"unknown_(\d+)_", p.name)
                                if m:
                                    used_ids.add(int(m.group(1)))
                        idx = (max(used_ids) + 1) if used_ids else 1
                        u_file = u_dir / f"unknown_{idx}_{qs_polarity.lower()}.png"
                        u_label = f"Unknown #{idx}"
                        if unknown_dir is not None:
                            write_image_bgr(u_file, badge_patch)
                        unknown_cache.append((u_label, sil, u_file))
                        qs_tech = u_label
                        unknown_path_str = str(u_file)

        row_right = max(
            anchor_box.x1,
            boost_box.x1 if boost_box else anchor_box.x1,
            qs_badge_bbox[2] if qs_badge_bbox else anchor_box.x1,
        )
        art_key = ArtifactKey(
            artifact_type=art_type,
            level=level,
            boost_pct=boost_pct,
            qs_polarity=qs_polarity,
            qs_tech=qs_tech,
        )
        results.append(
            DetectedArtifact(
                artifact=art_key,
                planet=planet,
                row_bbox=(anchor_box.x0, max(0, row_top), row_right, row_bot),
                boost_bbox=(boost_box.x0, boost_box.y0, boost_box.x1, boost_box.y1) if boost_box else None,
                qs_badge_bbox=qs_badge_bbox,
                qs_match_score=qs_score,
                unknown_badge_path=unknown_path_str,
            )
        )

    return planet, results


# ---------------------------------------------------------------------------
# Debug Overlay & Discord Formatting
# ---------------------------------------------------------------------------

def draw_debug_overlay(img_bgr: np.ndarray, detections: Sequence[DetectedArtifact]) -> np.ndarray:
    out = img_bgr.copy()
    for det in detections:
        a = det.artifact
        rx0, ry0, rx1, ry1 = det.row_bbox
        color = (0, 220, 255) if a.qs_polarity else (120, 220, 120)
        cv2.rectangle(out, (rx0, ry0), (rx1, ry1), color, 2)

        if det.qs_badge_bbox:
            bx0, by0, bx1, by1 = det.qs_badge_bbox
            bcolor = (255, 255, 255) if a.qs_polarity == "Light" else (255, 80, 220)
            cv2.rectangle(out, (bx0 - 2, by0 - 2), (bx1 + 2, by1 + 2), bcolor, 2)

        tag = f"{a.artifact_type} L{a.level} +{a.boost_pct}%"
        if a.qs_polarity:
            tag += f" [{a.qs_polarity} QS: {a.qs_tech}]"
        ty = max(18, ry0 - 6)
        cv2.putText(out, tag, (rx0, ty), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (0, 0, 0), 3, cv2.LINE_AA)
        cv2.putText(out, tag, (rx0, ty), cv2.FONT_HERSHEY_SIMPLEX, 0.52, color, 1, cv2.LINE_AA)
    return out


TYPE_EMOJI = {
    "Weapon": "🔴",
    "Shield": "🔵",
    "Combat": "🟢",
    "Drone": "🟡",
    "Miner": "🟣",
    "Trade": "📦",
    "Support": "🟢",
    "Transport": "📦",
}


def group_artifact_boosts(counts: Counter[ArtifactKey]) -> list[tuple[ArtifactKey, int, int]]:
    ordered = sorted(counts.items(), key=lambda entry: (
        -entry[0].level,
        TYPE_ORDER.get(entry[0].artifact_type, 99),
        entry[0].artifact_type,
        not entry[0].qs_polarity,
        entry[0].qs_polarity or "",
        entry[0].qs_tech or "",
        -entry[0].boost_pct,
    ))
    groups: list[tuple[ArtifactKey, int, int]] = []
    for art, qty in ordered:
        if groups:
            highest, _, group_qty = groups[-1]
            if (highest.level == art.level
                    and highest.artifact_type == art.artifact_type
                    and (highest.qs_polarity or "") == (art.qs_polarity or "")
                    and (highest.qs_tech or "") == (art.qs_tech or "")
                    and highest.boost_pct * 5 <= art.boost_pct * 6):
                groups[-1] = (highest, art.boost_pct, group_qty + qty)
                continue
        groups.append((art, art.boost_pct, qty))
    return groups


def format_boost(highest: int, lowest: int | None = None) -> str:
    if highest <= 0:
        return ""
    if lowest is None or lowest == highest:
        return f"+{highest}%"
    return f"+{lowest}%–+{highest}%"


def format_artifact_item(art: ArtifactKey, qty: int, lowest: int | None = None) -> str:
    details = [format_boost(art.boost_pct, lowest)] if art.boost_pct > 0 else []
    if art.qs_polarity:
        tech_part = f": {art.qs_tech}" if art.qs_tech else ""
        details.append(f"{art.qs_polarity} QS{tech_part}")
    detail_str = f" ({', '.join(details)})" if details else ""
    return f"{qty}x {art.artifact_type}{detail_str}"


def format_scannable_line(art: ArtifactKey, qty: int, lowest: int | None = None) -> str:
    emoji = TYPE_EMOJI.get(art.artifact_type, "▫️")
    boost = f" `{format_boost(art.boost_pct, lowest)}`" if art.boost_pct > 0 else ""
    qs = ""
    if art.qs_polarity:
        moon = "🌕" if art.qs_polarity == "Light" else "🌑"
        tech = f" **{art.qs_tech}**" if art.qs_tech else ""
        qs = f" — {moon} {art.qs_polarity}{tech}"
    return f"• {qty}× {emoji} **{art.artifact_type}**{boost}{qs}"


def format_discord_message(
    counts: Counter[ArtifactKey],
    *,
    style: str = "scannable",
    want: str | None = None,
    ign: str | None = None,
    note: str | None = None,
) -> str:
    total = sum(counts.values())
    if total == 0:
        return "No artifacts detected."

    ordered = group_artifact_boosts(counts)

    if style == "table":
        rows = [
            [
                str(art.level) if art.level > 0 else "-",
                f"{qty}x",
                art.artifact_type,
                format_boost(art.boost_pct, lowest) or "-",
                f"{art.qs_polarity}: {art.qs_tech or 'Unknown'}" if art.qs_polarity else "-",
            ]
            for art, lowest, qty in ordered
        ]
        headers = ["Lvl", "Qty", "Type", "Boost", "QS Tech"]
        widths = [max(len(h), *(len(r[i]) for r in rows)) for i, h in enumerate(headers)]
        pad_row = lambda cols: "  ".join(
            c.rjust(widths[i]) if i == 0 else c.ljust(widths[i]) for i, c in enumerate(cols)
        )
        sep = "  ".join("─" * w for w in widths)
        lines = [
            f"### WTS Artifacts ({total})" + (f" — IGN: `{ign}`" if ign else ""),
            "```",
            pad_row(headers),
            sep,
            *(pad_row(r) for r in rows),
            "```",
        ]
        if want:
            lines.append(f"**WTB:** {want}")
        if note:
            lines.append(note)
        return "\n".join(lines)

    by_level: dict[int, list[tuple[ArtifactKey, int, int]]] = defaultdict(list)
    for art, lowest, qty in ordered:
        by_level[art.level].append((art, lowest, qty))

    lines: list[str] = []
    if style == "compact":
        header = f"**[WTS] Artifacts ({total} total)**" + (f" — IGN: `{ign}`" if ign else "")
        lines.append(header)
        for level in sorted(by_level.keys(), reverse=True):
            items = by_level[level]
            lvl_label = f"Lvl {level}" if level > 0 else "Other"
            parts = [format_artifact_item(art, qty, lowest) for art, lowest, qty in items]
            lines.append(f"• **{lvl_label}:** {', '.join(parts)}")
        if want:
            lines.append(f"**[WTB]** {want}")
        if note:
            lines.append(note)
        return "\n".join(lines)

    # Default: "scannable"
    lines.append(f"### WTS Artifacts ({total})" + (f" — IGN: `{ign}`" if ign else ""))
    for idx, level in enumerate(sorted(by_level.keys(), reverse=True)):
        items = by_level[level]
        lvl_label = f"Lvl {level}" if level > 0 else "Other"
        if idx > 0:
            lines.append("")
        lines.append(f"**{lvl_label}**")
        for art, lowest, qty in items:
            lines.append(format_scannable_line(art, qty, lowest))

    if want or note:
        lines.append("")
    if want:
        lines.append(f"**WTB:** {want}")
    if note:
        lines.append(note)

    return "\n".join(lines)


def copy_to_clipboard(text: str) -> bool:
    try:
        if sys.platform == "win32":
            subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
                ],
                input=text.encode("utf-8"),
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return True
        if sys.platform == "darwin":
            subprocess.run(["pbcopy"], input=text.encode("utf-8"), check=True)
            return True
        subprocess.run(["xclip", "-selection", "clipboard"], input=text.encode("utf-8"), check=True)
        return True
    except Exception:
        return False


def collect_image_paths(inputs: Sequence[str]) -> list[Path]:
    paths: list[Path] = []
    for raw in inputs:
        p = Path(raw)
        if p.is_dir():
            for child in sorted(p.iterdir()):
                if child.is_file() and child.suffix.lower() in IMAGE_EXTENSIONS:
                    paths.append(child)
        elif p.is_file():
            paths.append(p)
        else:
            print(f"Warning: path not found, skipping: {p}", file=sys.stderr)
    return paths


# ---------------------------------------------------------------------------
# Interactive QS Badge Cropper (Tkinter)
# ---------------------------------------------------------------------------

def run_crop_qs_gui(image_path: Path, icons_dir: Path) -> int:
    import tkinter as tk
    from tkinter import messagebox
    from PIL import Image, ImageTk

    icons_dir.mkdir(parents=True, exist_ok=True)
    bgr = read_image_bgr(image_path)
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    orig_h, orig_w = rgb.shape[:2]

    root = tk.Tk()
    root.title(f"HS QS Tech Badge Cropper — {image_path.name}")

    max_w = int(root.winfo_screenwidth() * 0.88)
    max_h = int(root.winfo_screenheight() * 0.78)
    scale = min(1.0, max_w / orig_w, max_h / orig_h)
    disp_w, disp_h = max(1, int(round(orig_w * scale))), max(1, int(round(orig_h * scale)))

    pil_img = Image.fromarray(rgb)
    pil_disp = pil_img.resize((disp_w, disp_h), Image.Resampling.LANCZOS) if scale < 1.0 else pil_img
    tk_img = ImageTk.PhotoImage(pil_disp)

    tk.Label(
        root,
        text="Drag a box tightly around a QS tech rounded-square badge, type the tech name (e.g. 'Omega Shield'), and press Enter.",
        pady=6,
    ).pack()

    canvas = tk.Canvas(root, width=disp_w, height=disp_h, cursor="cross")
    canvas.pack()
    canvas.create_image(0, 0, anchor=tk.NW, image=tk_img)

    controls = tk.Frame(root, pady=8)
    controls.pack()
    tk.Label(controls, text="QS Tech Name:").pack(side=tk.LEFT, padx=(0, 6))
    name_var = tk.StringVar()
    entry = tk.Entry(controls, textvariable=name_var, width=22, font=("Segoe UI", 11))
    entry.pack(side=tk.LEFT, padx=(0, 8))

    status_var = tk.StringVar(value=f"Saving to: {icons_dir}")
    saved = [0]
    sel: dict[str, int | None] = {"x0": None, "y0": None, "x1": None, "y1": None, "rect": None}

    def on_down(ev: tk.Event) -> None:
        sel["x0"], sel["y0"], sel["x1"], sel["y1"] = ev.x, ev.y, ev.x, ev.y
        if sel["rect"] is not None:
            canvas.delete(sel["rect"])
        sel["rect"] = canvas.create_rectangle(ev.x, ev.y, ev.x, ev.y, outline="#00FF66", width=2)

    def on_drag(ev: tk.Event) -> None:
        if sel["rect"] is None:
            return
        sel["x1"] = max(0, min(ev.x, disp_w))
        sel["y1"] = max(0, min(ev.y, disp_h))
        canvas.coords(sel["rect"], sel["x0"], sel["y0"], sel["x1"], sel["y1"])

    def on_up(ev: tk.Event) -> None:
        on_drag(ev)
        entry.focus_set()

    def save_badge(_ev: object = None) -> None:
        if sel["x0"] is None or sel["x1"] is None:
            messagebox.showwarning("No Selection", "Drag a box around a QS badge first.")
            return
        x0, x1 = min(sel["x0"], sel["x1"]), max(sel["x0"], sel["x1"])
        y0, y1 = min(sel["y0"], sel["y1"]), max(sel["y0"], sel["y1"])
        if (x1 - x0) < 6 or (y1 - y0) < 6:
            messagebox.showwarning("Too Small", "Draw a larger box around the QS badge.")
            return
        raw_name = name_var.get().strip()
        if not raw_name:
            messagebox.showwarning("Missing Name", "Enter the QS tech name.")
            entry.focus_set()
            return

        ox0, oy0 = max(0, int(round(x0 / scale))), max(0, int(round(y0 / scale)))
        ox1, oy1 = min(orig_w, int(round(x1 / scale))), min(orig_h, int(round(y1 / scale)))
        crop = bgr[oy0:oy1, ox0:ox1]
        pol = infer_badge_polarity(crop) or "unknown"
        slug = re.sub(r"[^a-zA-Z0-9]+", "_", raw_name.lower()).strip("_")
        out_path = icons_dir / f"{slug}.png"
        idx = 2
        while out_path.exists():
            out_path = icons_dir / f"{slug}_{idx}.png"
            idx += 1
        write_image_bgr(out_path, crop)
        saved[0] += 1
        status_var.set(f"Saved {out_path.name} ({pol} QS, {crop.shape[1]}x{crop.shape[0]}px) | Total: {saved[0]}")
        name_var.set("")

    tk.Button(controls, text="Save Badge (Enter)", command=save_badge).pack(side=tk.LEFT, padx=(0, 8))
    tk.Button(controls, text="Done", command=root.destroy).pack(side=tk.LEFT)
    tk.Label(root, textvariable=status_var, fg="#226622", pady=4).pack()

    canvas.bind("<ButtonPress-1>", on_down)
    canvas.bind("<B1-Motion>", on_drag)
    canvas.bind("<ButtonRelease-1>", on_up)
    entry.bind("<Return>", save_badge)

    root.mainloop()
    print(f"Saved {saved[0]} QS badge template(s) to {icons_dir}")
    return 0


# ---------------------------------------------------------------------------
# CLI Commands
# ---------------------------------------------------------------------------

def cmd_scan(args: argparse.Namespace) -> int:
    icons_dir = Path(args.qs_icons_dir)
    qs_templates = load_qs_icons(icons_dir)
    images = collect_image_paths(args.inputs)
    if not images:
        print("No input images found.", file=sys.stderr)
        return 1

    unknown_dir = icons_dir / "unknown"
    debug_dir = Path(args.debug_dir) if args.debug_dir else None

    total_counts: Counter[ArtifactKey] = Counter()
    unknown_cache: list[tuple[str, np.ndarray, Path]] = []
    file_reports: list[dict] = []

    for img_path in images:
        img = read_image_bgr(img_path)
        planet, detections = parse_shipments_screenshot(
            img,
            qs_templates,
            qs_threshold=args.qs_threshold,
            unknown_dir=unknown_dir,
            unknown_cache=unknown_cache,
        )
        file_counts = Counter(d.artifact for d in detections)
        total_counts.update(file_counts)

        if debug_dir:
            overlay = draw_debug_overlay(img, detections)
            write_image_bgr(debug_dir / f"debug_{img_path.name}", overlay)

        file_reports.append(
            {
                "file": str(img_path),
                "planet": planet,
                "count": len(detections),
                "artifacts": [
                    {
                        "type": d.artifact.artifact_type,
                        "level": d.artifact.level,
                        "boost_pct": d.artifact.boost_pct,
                        "qs_polarity": d.artifact.qs_polarity,
                        "qs_tech": d.artifact.qs_tech,
                        "qs_match_score": round(d.qs_match_score, 3) if d.qs_match_score is not None else None,
                        "unknown_badge_path": d.unknown_badge_path,
                    }
                    for d in detections
                ],
            }
        )

        if not args.json and args.verbose:
            label = f"{img_path.name}" + (f" ({planet})" if planet else "")
            if not detections:
                print(f"[{label}] none")
            else:
                parts = [
                    format_artifact_item(k, v) + f" [L{k.level}]"
                    for k, v in sorted(file_counts.items(), key=lambda kv: kv[0].sort_key())
                ]
                print(f"[{label}] " + "; ".join(parts))

    message = format_discord_message(
        total_counts,
        style=args.style,
        want=args.want,
        ign=args.ign,
        note=args.note,
    )

    if args.json:
        payload = {
            "total": sum(total_counts.values()),
            "discord_message": message,
            "files": file_reports,
        }
        print(json.dumps(payload, indent=2))
    else:
        print("\n" + message)
        if unknown_cache:
            print(f"\nSaved {len(unknown_cache)} unlabeled QS badge(s) to {unknown_dir}:")
            for u_label, _, u_path in unknown_cache:
                print(f"  {u_label}: {u_path}")
            print('Name them once with: python hs_arts.py label-badge <path> "<Tech Name>"')
        if debug_dir:
            print(f"\nDebug overlays written to: {debug_dir.resolve()}")
        if not args.no_copy and sum(total_counts.values()) > 0:
            if copy_to_clipboard(message):
                print("\n(Copied Discord message to clipboard!)")

    return 0


def cmd_capture(args: argparse.Namespace) -> int:
    import mss

    icons_dir = Path(args.qs_icons_dir)
    qs_templates = load_qs_icons(icons_dir)
    unknown_dir = icons_dir / "unknown"
    debug_dir = Path(args.debug_dir) if args.debug_dir else None

    history: list[tuple[str | None, Counter[ArtifactKey]]] = []
    unknown_cache: list[tuple[str, np.ndarray, Path]] = []

    print(f"Loaded {len(qs_templates)} QS tech icon(s) from {icons_dir}.")
    print("Open a planet's SHIPMENTS screen in Hades' Star on Steam, then:")
    print("  [Enter]   Capture screen & count artifacts on this planet")
    print("  u + Enter Undo last capture")
    print("  d + Enter Done -> generate & copy Discord trade message")
    print("  q + Enter Quit without copying\n")

    with mss.mss() as sct:
        monitors = sct.monitors
        if args.monitor < 0 or args.monitor >= len(monitors):
            print(f"Invalid monitor index {args.monitor}. Available: 0..{len(monitors) - 1}", file=sys.stderr)
            return 1
        monitor = monitors[args.monitor]

        snap_num = 0
        while True:
            cmd = input(f"Planet #{len(history) + 1} [Enter=snap / u=undo / d=done / q=quit]: ").strip().lower()
            if cmd == "q":
                return 0
            if cmd == "d":
                break
            if cmd == "u":
                if history:
                    pl, removed = history.pop()
                    print(f"  Undid {pl or 'last capture'} ({sum(removed.values())} artifacts removed).")
                else:
                    print("  Nothing to undo.")
                continue

            raw = np.array(sct.grab(monitor))
            bgr = cv2.cvtColor(raw, cv2.COLOR_BGRA2BGR)
            planet, detections = parse_shipments_screenshot(
                bgr,
                qs_templates,
                qs_threshold=args.qs_threshold,
                unknown_dir=unknown_dir,
                unknown_cache=unknown_cache,
            )
            counts = Counter(d.artifact for d in detections)
            history.append((planet, counts))
            snap_num += 1

            if debug_dir:
                overlay = draw_debug_overlay(bgr, detections)
                write_image_bgr(debug_dir / f"capture_{snap_num:02d}.png", overlay)

            if not detections:
                print(f"  [{planet or 'Unknown planet'}] No artifacts found.")
            else:
                parts = [
                    format_artifact_item(k, v) + f" [L{k.level}]"
                    for k, v in sorted(counts.items(), key=lambda kv: kv[0].sort_key())
                ]
                print(f"  [{planet or 'Planet'}] " + "; ".join(parts))

    total_counts: Counter[ArtifactKey] = Counter()
    for _, c in history:
        total_counts.update(c)

    message = format_discord_message(
        total_counts,
        style=args.style,
        want=args.want,
        ign=args.ign,
        note=args.note,
    )
    print("\n" + message)
    if not args.no_copy and sum(total_counts.values()) > 0:
        if copy_to_clipboard(message):
            print("\n(Copied Discord message to clipboard!)")
    return 0


def cmd_label_badge(args: argparse.Namespace) -> int:
    src = Path(args.badge_path)
    if not src.is_file():
        print(f"Badge file not found: {src}", file=sys.stderr)
        return 1
    icons_dir = Path(args.qs_icons_dir)
    icons_dir.mkdir(parents=True, exist_ok=True)
    slug = re.sub(r"[^a-zA-Z0-9]+", "_", args.tech_name.strip().lower()).strip("_")
    if not slug:
        print("Tech name cannot be empty.", file=sys.stderr)
        return 1
    dest = icons_dir / f"{slug}.png"
    idx = 2
    while dest.exists():
        dest = icons_dir / f"{slug}_{idx}.png"
        idx += 1
    shutil.copy2(src, dest)
    if args.delete_source:
        src.unlink(missing_ok=True)
    print(f"Saved QS tech icon '{pretty_tech_name(dest.stem)}' -> {dest}")
    return 0


def cmd_list_icons(args: argparse.Namespace) -> int:
    icons_dir = Path(args.qs_icons_dir)
    icons = load_qs_icons(icons_dir)
    if not icons:
        print(f"No named QS tech icons in {icons_dir}")
        return 0
    print(f"Named QS tech icons in {icons_dir} ({len(icons)}):")
    for ic in icons:
        print(f"  - {ic.path.name:28s} -> {ic.display_name}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="hs_arts.py",
        description="Scan Hades' Star: Dark Nebula Shipments screenshots and generate Discord trade messages.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common_scan_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("--qs-icons-dir", default="qs_icons", help="Directory for named QS tech badge icons (default: qs_icons).")
        p.add_argument("--qs-threshold", type=float, default=0.45, help="QS badge silhouette match threshold (default: 0.45).")
        p.add_argument("--style", choices=["scannable", "table", "compact"], default="scannable", help="Discord message format style.")
        p.add_argument("--want", default=None, help="Optional WTB line, e.g. 'Lvl 11 Weapon (1:1)'.")
        p.add_argument("--ign", default=None, help="Optional in-game name for header.")
        p.add_argument("--note", default=None, help="Optional footer note.")
        p.add_argument("--debug-dir", default=None, help="Directory to write annotated verification overlays.")
        p.add_argument("--no-copy", action="store_true", help="Do not copy Discord message to clipboard.")

    p_scan = sub.add_parser("scan", help="Scan Shipments screenshot file(s) or a folder.")
    p_scan.add_argument("inputs", nargs="+", help="Screenshot file(s) or folder(s).")
    add_common_scan_args(p_scan)
    p_scan.add_argument("-v", "--verbose", action="store_true", help="Print per-planet breakdown.")
    p_scan.add_argument("--json", action="store_true", help="Output structured JSON.")

    p_cap = sub.add_parser("capture", help="Interactively capture planet Shipments live on Steam.")
    add_common_scan_args(p_cap)
    p_cap.add_argument("--monitor", type=int, default=1, help="Monitor index for mss capture (default: 1).")

    p_crop = sub.add_parser("crop-qs", help="Interactively crop QS tech badges from any screenshot (e.g. Research Station).")
    p_crop.add_argument("image", help="Screenshot path.")
    p_crop.add_argument("--qs-icons-dir", default="qs_icons", help="Directory to save named QS tech icons.")

    p_lbl = sub.add_parser("label-badge", help="Promote an unknown QS badge crop into qs_icons/ with a tech name.")
    p_lbl.add_argument("badge_path", help="Path to the cropped badge PNG (e.g. qs_icons/unknown/unknown_1_dark.png).")
    p_lbl.add_argument("tech_name", help="Human-readable tech name (e.g. 'Omega Shield').")
    p_lbl.add_argument("--qs-icons-dir", default="qs_icons", help="Directory for named QS tech icons.")
    p_lbl.add_argument("--delete-source", action="store_true", help="Remove the source unknown badge file after copying.")

    p_list = sub.add_parser("list-icons", help="List named QS tech icons.")
    p_list.add_argument("--qs-icons-dir", default="qs_icons", help="Directory for named QS tech icons.")

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "scan":
        return cmd_scan(args)
    if args.command == "capture":
        return cmd_capture(args)
    if args.command == "crop-qs":
        return run_crop_qs_gui(Path(args.image), Path(args.qs_icons_dir))
    if args.command == "label-badge":
        return cmd_label_badge(args)
    if args.command == "list-icons":
        return cmd_list_icons(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
