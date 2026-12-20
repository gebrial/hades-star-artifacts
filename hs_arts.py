#!/usr/bin/env python3
"""
Hades' Star Artifact Scanner & Discord Trade Message Generator.

Deterministic OpenCV template-matching tool for counting artifacts across
multiple planet screenshots (Steam or mobile) and formatting a ready-to-paste
Discord trade message.

Usage:
  1. Crop artifact templates once from 1-2 screenshots:
       python hs_arts.py crop screenshot.png --profile steam
  2. Scan a folder or list of screenshots:
       python hs_arts.py scan screenshots/ --profile steam --want "RS10 Tet 1:1"
  3. Or capture planets live while playing on Steam:
       python hs_arts.py capture --profile steam --want "RS10 Tet 1:1"
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Iterable, Sequence

import cv2
import numpy as np

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".bmp", ".webp"}

KIND_ALIASES = {
    "orb": "orb",
    "o": "orb",
    "tet": "tet",
    "tetra": "tet",
    "tetrahedron": "tet",
    "t": "tet",
    "cry": "cry",
    "crys": "cry",
    "crystal": "cry",
    "blue": "cry",
    "bc": "cry",
    "c": "cry",
}

KIND_DISPLAY = {
    "orb": "Orb",
    "tet": "Tet",
    "cry": "Cry",
}

KIND_ORDER = {"orb": 0, "tet": 1, "cry": 2}

LABEL_PATTERN = re.compile(
    r"^(?P<dark>dark[_-]?|d)?(?P<kind>orb|tetrahedron|tetra|tet|crystal|crys|cry|blue|bc|o|t|c)[_-]?(?P<level>\d+)(?:[_-].*)?$",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ArtifactKey:
    is_dark: bool
    kind: str  # 'orb', 'tet', 'cry', or custom string
    level: int  # 0 if unknown/custom

    @property
    def canonical_label(self) -> str:
        if self.level == 0:
            return self.kind
        prefix = "d" if self.is_dark else ""
        return f"{prefix}{self.kind}{self.level}"

    @property
    def display_kind(self) -> str:
        base = KIND_DISPLAY.get(self.kind, self.kind.title())
        return f"Dark {base}" if self.is_dark else base

    @property
    def tier_label(self) -> str:
        if self.level == 0:
            return "Other"
        return f"DRS{self.level}" if self.is_dark else f"RS{self.level}"

    def sort_key(self) -> tuple[int, int, int, str]:
        return (
            1 if self.is_dark else 0,
            -self.level,
            KIND_ORDER.get(self.kind, 99),
            self.kind,
        )


@dataclass
class TemplateSpec:
    name: str
    artifact: ArtifactKey
    path: Path
    image: np.ndarray  # BGR
    lab_mean: np.ndarray  # Mean LAB color for color verification


@dataclass
class Detection:
    artifact: ArtifactKey
    template_name: str
    score: float
    x: int
    y: int
    w: int
    h: int
    scale: float


def parse_artifact_label(raw_name: str) -> ArtifactKey:
    """Parse a template filename stem like 'orb10', 'dorb10_v2', 'dark_tet9'."""
    stem = raw_name.strip().lower()
    m = LABEL_PATTERN.match(stem)
    if not m:
        # Strip trailing _v2 / _2 style variant suffix for custom labels
        cleaned = re.sub(r"[_-]v?\d+$", "", stem)
        return ArtifactKey(is_dark=False, kind=cleaned or stem, level=0)

    is_dark = bool(m.group("dark"))
    kind_raw = m.group("kind").lower()
    kind = KIND_ALIASES.get(kind_raw, kind_raw)
    level = int(m.group("level"))
    return ArtifactKey(is_dark=is_dark, kind=kind, level=level)


def read_image_bgr(path: Path) -> np.ndarray:
    """Read an image in BGR format, supporting Unicode paths on Windows."""
    data = np.fromfile(str(path), dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError(f"Could not read image: {path}")
    return img


def write_image_bgr(path: Path, img: np.ndarray) -> None:
    """Write an image in BGR format, supporting Unicode paths on Windows."""
    path.parent.mkdir(parents=True, exist_ok=True)
    ext = path.suffix.lower() or ".png"
    ok, buf = cv2.imencode(ext, img)
    if not ok:
        raise ValueError(f"Could not encode image to {path}")
    buf.tofile(str(path))


def compute_center_lab_mean(bgr_patch: np.ndarray) -> np.ndarray:
    """Compute mean CIELAB color of the central 60% of a patch (avoids border noise)."""
    h, w = bgr_patch.shape[:2]
    y0, y1 = int(h * 0.2), max(int(h * 0.8), int(h * 0.2) + 1)
    x0, x1 = int(w * 0.2), max(int(w * 0.8), int(w * 0.2) + 1)
    center = bgr_patch[y0:y1, x0:x1]
    lab = cv2.cvtColor(center, cv2.COLOR_BGR2LAB).astype(np.float32)
    return lab.mean(axis=(0, 1))


def load_templates(template_dir: Path) -> list[TemplateSpec]:
    """Load all PNG/JPG templates from a directory."""
    if not template_dir.exists():
        return []

    templates: list[TemplateSpec] = []
    for path in sorted(template_dir.iterdir()):
        if not path.is_file() or path.suffix.lower() not in IMAGE_EXTENSIONS:
            continue
        img = read_image_bgr(path)
        artifact = parse_artifact_label(path.stem)
        templates.append(
            TemplateSpec(
                name=path.stem,
                artifact=artifact,
                path=path,
                image=img,
                lab_mean=compute_center_lab_mean(img),
            )
        )
    return templates


def parse_roi(roi_str: str, img_w: int, img_h: int) -> tuple[int, int, int, int]:
    """
    Parse ROI string 'x,y,w,h'.
    Values <= 1.0 are treated as fractions of image width/height; > 1.0 as pixels.
    """
    parts = [float(p.strip()) for p in roi_str.split(",")]
    if len(parts) != 4:
        raise ValueError("--roi must have 4 comma-separated values: x,y,w,h")
    x, y, w, h = parts
    if max(parts) <= 1.0:
        rx = int(round(x * img_w))
        ry = int(round(y * img_h))
        rw = int(round(w * img_w))
        rh = int(round(h * img_h))
    else:
        rx, ry, rw, rh = int(round(x)), int(round(y)), int(round(w)), int(round(h))

    rx = max(0, min(rx, img_w - 1))
    ry = max(0, min(ry, img_h - 1))
    rw = max(1, min(rw, img_w - rx))
    rh = max(1, min(rh, img_h - ry))
    return rx, ry, rw, rh


def box_iou(a: Detection, b: Detection) -> float:
    ax2, ay2 = a.x + a.w, a.y + a.h
    bx2, by2 = b.x + b.w, b.y + b.h
    ix1, iy1 = max(a.x, b.x), max(a.y, b.y)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    iw, ih = max(0, ix2 - ix1), max(0, iy2 - iy1)
    inter = iw * ih
    if inter == 0:
        return 0.0
    union = a.w * a.h + b.w * b.h - inter
    return inter / union if union > 0 else 0.0


def non_max_suppression(
    detections: Sequence[Detection],
    iou_threshold: float = 0.35,
) -> list[Detection]:
    """Cross-template NMS: keeps the highest-scoring detection at each location."""
    ordered = sorted(detections, key=lambda d: d.score, reverse=True)
    kept: list[Detection] = []
    for cand in ordered:
        cand_cx = cand.x + cand.w / 2.0
        cand_cy = cand.y + cand.h / 2.0
        duplicate = False
        for prev in kept:
            if box_iou(cand, prev) >= iou_threshold:
                duplicate = True
                break
            prev_cx = prev.x + prev.w / 2.0
            prev_cy = prev.y + prev.h / 2.0
            min_dim = min(cand.w, cand.h, prev.w, prev.h)
            if abs(cand_cx - prev_cx) < min_dim * 0.45 and abs(cand_cy - prev_cy) < min_dim * 0.45:
                duplicate = True
                break
        if not duplicate:
            kept.append(cand)
    return kept


def scan_image(
    img: np.ndarray,
    templates: Sequence[TemplateSpec],
    threshold: float = 0.82,
    scales: Sequence[float] = (1.0,),
    roi: str | None = None,
    color_check: bool = True,
    max_lab_dist: float = 28.0,
) -> list[Detection]:
    """Detect all matching artifact templates in a BGR image."""
    img_h, img_w = img.shape[:2]
    offset_x, offset_y = 0, 0
    search_img = img

    if roi:
        rx, ry, rw, rh = parse_roi(roi, img_w, img_h)
        search_img = img[ry : ry + rh, rx : rx + rw]
        offset_x, offset_y = rx, ry

    sh, sw = search_img.shape[:2]
    candidates: list[Detection] = []

    for tmpl in templates:
        th0, tw0 = tmpl.image.shape[:2]
        for scale in scales:
            tw = max(4, int(round(tw0 * scale)))
            th = max(4, int(round(th0 * scale)))
            if tw >= sw or th >= sh:
                continue

            if scale == 1.0:
                scaled_tmpl = tmpl.image
            else:
                interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_CUBIC
                scaled_tmpl = cv2.resize(tmpl.image, (tw, th), interpolation=interp)

            result = cv2.matchTemplate(search_img, scaled_tmpl, cv2.TM_CCOEFF_NORMED)
            ys, xs = np.where(result >= threshold)
            if len(xs) == 0:
                continue

            # Local peak suppression per template+scale to keep candidate list fast
            scores = result[ys, xs]
            order = np.argsort(scores)[::-1]
            local_kept: list[tuple[int, int]] = []

            for idx in order:
                x = int(xs[idx])
                y = int(ys[idx])
                score = float(scores[idx])

                too_close = False
                for kx, ky in local_kept:
                    if abs(x - kx) < tw * 0.45 and abs(y - ky) < th * 0.45:
                        too_close = True
                        break
                if too_close:
                    continue

                if color_check:
                    patch = search_img[y : y + th, x : x + tw]
                    patch_lab = compute_center_lab_mean(patch)
                    # Weight chromatic channels (a, b) slightly more than lightness (L)
                    diff = patch_lab - tmpl.lab_mean
                    lab_dist = float(np.sqrt(0.5 * diff[0] ** 2 + diff[1] ** 2 + diff[2] ** 2))
                    if lab_dist > max_lab_dist:
                        continue

                local_kept.append((x, y))
                candidates.append(
                    Detection(
                        artifact=tmpl.artifact,
                        template_name=tmpl.name,
                        score=score,
                        x=x + offset_x,
                        y=y + offset_y,
                        w=tw,
                        h=th,
                        scale=scale,
                    )
                )

    return non_max_suppression(candidates)


def draw_debug_overlay(img: np.ndarray, detections: Sequence[Detection]) -> np.ndarray:
    """Draw bounding boxes and labels onto a copy of the image for visual verification."""
    out = img.copy()
    colors = {
        "orb": (0, 215, 255),   # Gold (BGR)
        "tet": (255, 200, 0),   # Cyan
        "cry": (255, 100, 220), # Magenta/Violet
    }
    for det in detections:
        color = colors.get(det.artifact.kind, (80, 255, 80))
        if det.artifact.is_dark:
            color = (220, 80, 255)
        cv2.rectangle(out, (det.x, det.y), (det.x + det.w, det.y + det.h), color, 2)
        label = f"{det.artifact.canonical_label} ({det.score:.2f})"
        ty = max(16, det.y - 6)
        cv2.putText(out, label, (det.x, ty), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 0), 3, cv2.LINE_AA)
        cv2.putText(out, label, (det.x, ty), cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 1, cv2.LINE_AA)
    return out


def format_discord_message(
    counts: Counter[ArtifactKey],
    *,
    style: str = "compact",
    want: str | None = None,
    ign: str | None = None,
    note: str | None = None,
) -> str:
    """Format aggregated artifact counts into a Discord-ready trade message."""
    total = sum(counts.values())
    if total == 0:
        return "No artifacts detected."

    # Group by (is_dark, level)
    grouped: dict[tuple[bool, int], list[tuple[ArtifactKey, int]]] = defaultdict(list)
    for art, qty in sorted(counts.items(), key=lambda kv: kv[0].sort_key()):
        grouped[(art.is_dark, art.level)].append((art, qty))

    lines: list[str] = []
    header = f"**[WTS] Artifacts ({total} total)**"
    if ign:
        header += f" — IGN: `{ign}`"
    lines.append(header)

    for (is_dark, level), items in sorted(grouped.items(), key=lambda kv: (1 if kv[0][0] else 0, -kv[0][1])):
        tier = f"DRS{level}" if (is_dark and level > 0) else (f"RS{level}" if level > 0 else "Other")
        tier_total = sum(q for _, q in items)

        if style == "detailed":
            lines.append(f"• **{tier}** ({tier_total}):")
            for art, qty in items:
                lines.append(f"  - {qty}x {art.display_kind}")
        else:
            parts = [f"{qty}x {art.display_kind}" for art, qty in items]
            lines.append(f"• **{tier}:** {', '.join(parts)}")

    if want:
        lines.append(f"**[WTB]** {want}")
    if note:
        lines.append(note)

    return "\n".join(lines)


def copy_to_clipboard(text: str) -> bool:
    """Copy text to the OS clipboard without requiring extra packages."""
    try:
        if sys.platform == "win32":
            # PowerShell Set-Clipboard preserves UTF-8 characters (like bullet points & em-dashes)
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


def resolve_template_dir(base_dir: Path, profile: str) -> Path:
    return base_dir / profile


def next_template_path(template_dir: Path, label: str) -> Path:
    """Return templates/<profile>/<label>.png, adding _2, _3 if it already exists."""
    clean = re.sub(r"[^a-zA-Z0-9_-]+", "_", label.strip().lower()).strip("_")
    if not clean:
        clean = "artifact"
    candidate = template_dir / f"{clean}.png"
    if not candidate.exists():
        return candidate
    idx = 2
    while True:
        candidate = template_dir / f"{clean}_{idx}.png"
        if not candidate.exists():
            return candidate
        idx += 1


# ---------------------------------------------------------------------------
# Interactive Visual Cropper (Tkinter)
# ---------------------------------------------------------------------------

def run_crop_gui(image_path: Path, template_dir: Path) -> int:
    import tkinter as tk
    from tkinter import messagebox
    from PIL import Image, ImageTk

    template_dir.mkdir(parents=True, exist_ok=True)
    bgr = read_image_bgr(image_path)
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    orig_h, orig_w = rgb.shape[:2]

    root = tk.Tk()
    root.title(f"HS Artifact Template Cropper — {image_path.name} ({template_dir.name})")

    screen_w = root.winfo_screenwidth()
    screen_h = root.winfo_screenheight()
    max_w = int(screen_w * 0.88)
    max_h = int(screen_h * 0.78)
    display_scale = min(1.0, max_w / orig_w, max_h / orig_h)
    disp_w = max(1, int(round(orig_w * display_scale)))
    disp_h = max(1, int(round(orig_h * display_scale)))

    pil_img = Image.fromarray(rgb)
    if display_scale < 1.0:
        pil_disp = pil_img.resize((disp_w, disp_h), Image.Resampling.LANCZOS)
    else:
        pil_disp = pil_img
    tk_img = ImageTk.PhotoImage(pil_disp)

    # Top instructions
    info = tk.Label(
        root,
        text="Drag a box tightly around an artifact icon + its level badge, type a label (e.g. orb10, tet10, cry10, dorb10), then press Enter or click Save.",
        pady=6,
    )
    info.pack()

    canvas = tk.Canvas(root, width=disp_w, height=disp_h, cursor="cross")
    canvas.pack()
    canvas.create_image(0, 0, anchor=tk.NW, image=tk_img)

    controls = tk.Frame(root, pady=8)
    controls.pack()

    tk.Label(controls, text="Label:").pack(side=tk.LEFT, padx=(0, 6))
    label_var = tk.StringVar()
    entry = tk.Entry(controls, textvariable=label_var, width=18, font=("Segoe UI", 11))
    entry.pack(side=tk.LEFT, padx=(0, 8))

    status_var = tk.StringVar(value=f"Saving to: {template_dir}")
    saved_count = [0]
    selection: dict[str, int | None] = {"x0": None, "y0": None, "x1": None, "y1": None, "rect": None}

    def on_mouse_down(event: tk.Event) -> None:
        selection["x0"] = event.x
        selection["y0"] = event.y
        selection["x1"] = event.x
        selection["y1"] = event.y
        if selection["rect"] is not None:
            canvas.delete(selection["rect"])
        selection["rect"] = canvas.create_rectangle(
            event.x, event.y, event.x, event.y, outline="#00FF66", width=2
        )

    def on_mouse_drag(event: tk.Event) -> None:
        if selection["rect"] is None:
            return
        selection["x1"] = max(0, min(event.x, disp_w))
        selection["y1"] = max(0, min(event.y, disp_h))
        canvas.coords(
            selection["rect"],
            selection["x0"],
            selection["y0"],
            selection["x1"],
            selection["y1"],
        )

    def on_mouse_up(event: tk.Event) -> None:
        on_mouse_drag(event)
        entry.focus_set()

    def save_selection(_event: object = None) -> None:
        if selection["x0"] is None or selection["x1"] is None:
            messagebox.showwarning("No Selection", "Drag a box around an artifact icon first.")
            return
        x0 = min(selection["x0"], selection["x1"])
        x1 = max(selection["x0"], selection["x1"])
        y0 = min(selection["y0"], selection["y1"])
        y1 = max(selection["y0"], selection["y1"])
        if (x1 - x0) < 6 or (y1 - y0) < 6:
            messagebox.showwarning("Selection Too Small", "Draw a larger box around the icon.")
            return

        label = label_var.get().strip()
        if not label:
            messagebox.showwarning("Missing Label", "Type a label like orb10, tet10, cry10, or dorb10.")
            entry.focus_set()
            return

        # Map back to original image pixels
        ox0 = max(0, int(round(x0 / display_scale)))
        oy0 = max(0, int(round(y0 / display_scale)))
        ox1 = min(orig_w, int(round(x1 / display_scale)))
        oy1 = min(orig_h, int(round(y1 / display_scale)))

        crop_bgr = bgr[oy0:oy1, ox0:ox1]
        out_path = next_template_path(template_dir, label)
        write_image_bgr(out_path, crop_bgr)
        saved_count[0] += 1
        parsed = parse_artifact_label(out_path.stem)
        status_var.set(
            f"Saved {out_path.name} ({crop_bgr.shape[1]}x{crop_bgr.shape[0]}px -> {parsed.tier_label} {parsed.display_kind}) | Total saved: {saved_count[0]}"
        )
        label_var.set("")

    save_btn = tk.Button(controls, text="Save Template (Enter)", command=save_selection)
    save_btn.pack(side=tk.LEFT, padx=(0, 8))

    done_btn = tk.Button(controls, text="Done", command=root.destroy)
    done_btn.pack(side=tk.LEFT)

    status_label = tk.Label(root, textvariable=status_var, fg="#226622", pady=4)
    status_label.pack()

    canvas.bind("<ButtonPress-1>", on_mouse_down)
    canvas.bind("<B1-Motion>", on_mouse_drag)
    canvas.bind("<ButtonRelease-1>", on_mouse_up)
    entry.bind("<Return>", save_selection)

    root.mainloop()
    print(f"Saved {saved_count[0]} template(s) to {template_dir}")
    return 0


# ---------------------------------------------------------------------------
# CLI Commands
# ---------------------------------------------------------------------------

def parse_scales(scales_str: str) -> tuple[float, ...]:
    vals = tuple(float(s.strip()) for s in scales_str.split(",") if s.strip())
    if not vals:
        raise ValueError("--scales must contain at least one positive number")
    return vals


def cmd_scan(args: argparse.Namespace) -> int:
    template_dir = resolve_template_dir(Path(args.templates_dir), args.profile)
    templates = load_templates(template_dir)
    if not templates:
        print(
            f"No templates found in {template_dir}.\n"
            f"Run: python hs_arts.py crop <screenshot.png> --profile {args.profile}",
            file=sys.stderr,
        )
        return 1

    images = collect_image_paths(args.inputs)
    if not images:
        print("No input images found.", file=sys.stderr)
        return 1

    scales = parse_scales(args.scales)
    total_counts: Counter[ArtifactKey] = Counter()
    per_file_results: list[dict] = []

    debug_dir = Path(args.debug_dir) if args.debug_dir else None

    for img_path in images:
        img = read_image_bgr(img_path)
        detections = scan_image(
            img,
            templates,
            threshold=args.threshold,
            scales=scales,
            roi=args.roi,
            color_check=not args.no_color_check,
            max_lab_dist=args.max_color_dist,
        )
        file_counts = Counter(d.artifact for d in detections)
        total_counts.update(file_counts)

        if debug_dir:
            overlay = draw_debug_overlay(img, detections)
            write_image_bgr(debug_dir / f"debug_{img_path.name}", overlay)

        per_file_results.append(
            {
                "file": str(img_path),
                "count": len(detections),
                "artifacts": {k.canonical_label: v for k, v in sorted(file_counts.items(), key=lambda kv: kv[0].sort_key())},
            }
        )

        if not args.json and args.verbose:
            summary = ", ".join(
                f"{v}x {k.tier_label} {k.display_kind}"
                for k, v in sorted(file_counts.items(), key=lambda kv: kv[0].sort_key())
            )
            print(f"[{img_path.name}] {summary or 'none'}")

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
            "counts": {k.canonical_label: v for k, v in sorted(total_counts.items(), key=lambda kv: kv[0].sort_key())},
            "discord_message": message,
            "files": per_file_results,
        }
        print(json.dumps(payload, indent=2))
    else:
        print("\n" + message)
        if debug_dir:
            print(f"\nDebug overlays written to: {debug_dir.resolve()}")
        if not args.no_copy and sum(total_counts.values()) > 0:
            if copy_to_clipboard(message):
                print("\n(Copied Discord message to clipboard!)")

    return 0


def cmd_capture(args: argparse.Namespace) -> int:
    import mss

    template_dir = resolve_template_dir(Path(args.templates_dir), args.profile)
    templates = load_templates(template_dir)
    if not templates:
        print(
            f"No templates found in {template_dir}.\n"
            f"Take one Steam screenshot and run: python hs_arts.py crop <screenshot.png> --profile {args.profile}",
            file=sys.stderr,
        )
        return 1

    scales = parse_scales(args.scales)
    debug_dir = Path(args.debug_dir) if args.debug_dir else None
    history: list[Counter[ArtifactKey]] = []

    print(f"Loaded {len(templates)} template(s) from {template_dir}.")
    print("Click a planet in Hades' Star, then:")
    print("  [Enter]   Capture screen & count artifacts on this planet")
    print("  u + Enter Undo last capture")
    print("  d + Enter Done -> generate & copy Discord trade message")
    print("  q + Enter Quit without copying\n")

    with mss.mss() as sct:
        monitors = sct.monitors
        mon_idx = args.monitor
        if mon_idx < 0 or mon_idx >= len(monitors):
            print(f"Invalid monitor index {mon_idx}. Available: 0..{len(monitors) - 1}", file=sys.stderr)
            return 1
        monitor = monitors[mon_idx]

        snap_num = 0
        while True:
            cmd = input(f"Planet #{len(history) + 1} [Enter=snap / u=undo / d=done / q=quit]: ").strip().lower()
            if cmd == "q":
                return 0
            if cmd == "d":
                break
            if cmd == "u":
                if history:
                    removed = history.pop()
                    print(f"  Undid last capture ({sum(removed.values())} artifacts removed).")
                else:
                    print("  Nothing to undo.")
                continue

            raw = np.array(sct.grab(monitor))
            bgr = cv2.cvtColor(raw, cv2.COLOR_BGRA2BGR)
            detections = scan_image(
                bgr,
                templates,
                threshold=args.threshold,
                scales=scales,
                roi=args.roi,
                color_check=not args.no_color_check,
                max_lab_dist=args.max_color_dist,
            )
            counts = Counter(d.artifact for d in detections)
            history.append(counts)
            snap_num += 1

            if debug_dir:
                overlay = draw_debug_overlay(bgr, detections)
                write_image_bgr(debug_dir / f"capture_{snap_num:02d}.png", overlay)

            summary = ", ".join(
                f"{v}x {k.tier_label} {k.display_kind}"
                for k, v in sorted(counts.items(), key=lambda kv: kv[0].sort_key())
            )
            print(f"  Found: {summary or 'none'}")

    total_counts: Counter[ArtifactKey] = Counter()
    for c in history:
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


def cmd_list_templates(args: argparse.Namespace) -> int:
    template_dir = resolve_template_dir(Path(args.templates_dir), args.profile)
    templates = load_templates(template_dir)
    if not templates:
        print(f"No templates in {template_dir}")
        return 0
    print(f"Templates in {template_dir} ({len(templates)}):")
    for t in templates:
        h, w = t.image.shape[:2]
        print(f"  - {t.path.name:20s} -> {t.artifact.tier_label:5s} {t.artifact.display_kind:14s} ({w}x{h}px)")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="hs_arts.py",
        description="Count Hades' Star artifacts from screenshots and generate Discord trade messages.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # Shared options helper
    def add_common_args(p: argparse.ArgumentParser) -> None:
        p.add_argument("--profile", default="steam", help="Template profile folder name (e.g. steam, mobile).")
        p.add_argument("--templates-dir", default="templates", help="Base directory for templates (default: templates).")

    def add_scan_args(p: argparse.ArgumentParser) -> None:
        add_common_args(p)
        p.add_argument("--threshold", type=float, default=0.82, help="Match threshold 0..1 (default: 0.82).")
        p.add_argument(
            "--scales",
            default="1.0",
            help="Comma-separated scale factors for multi-scale matching (e.g. 0.9,0.95,1.0,1.05,1.1).",
        )
        p.add_argument(
            "--roi",
            default=None,
            help="Optional region of interest 'x,y,w,h' (0..1 fractions or pixels) to restrict scanning.",
        )
        p.add_argument("--no-color-check", action="store_true", help="Disable CIELAB color verification.")
        p.add_argument("--max-color-dist", type=float, default=28.0, help="Max CIELAB color distance (default: 28.0).")
        p.add_argument("--style", choices=["compact", "detailed"], default="compact", help="Discord message style.")
        p.add_argument("--want", default=None, help="Optional WTB line, e.g. 'RS10 Tet (1:1 swap)'.")
        p.add_argument("--ign", default=None, help="Optional in-game name to include in header.")
        p.add_argument("--note", default=None, help="Optional extra footer line.")
        p.add_argument("--debug-dir", default=None, help="Directory to save annotated verification screenshots.")
        p.add_argument("--no-copy", action="store_true", help="Do not copy result to clipboard.")

    # crop
    p_crop = sub.add_parser("crop", help="Interactively crop artifact icon templates from a screenshot.")
    p_crop.add_argument("image", help="Path to a screenshot containing artifact icons.")
    add_common_args(p_crop)

    # scan
    p_scan = sub.add_parser("scan", help="Scan screenshot file(s) or a folder and generate a Discord trade message.")
    p_scan.add_argument("inputs", nargs="+", help="Image file(s) or folder(s) of screenshots.")
    add_scan_args(p_scan)
    p_scan.add_argument("-v", "--verbose", action="store_true", help="Print per-screenshot counts.")
    p_scan.add_argument("--json", action="store_true", help="Output JSON instead of formatted text.")

    # capture
    p_cap = sub.add_parser("capture", help="Interactively capture planets live on Steam and count artifacts.")
    add_scan_args(p_cap)
    p_cap.add_argument("--monitor", type=int, default=1, help="Monitor index for mss capture (default: 1 = primary).")

    # list-templates
    p_list = sub.add_parser("list-templates", help="List loaded templates for a profile.")
    add_common_args(p_list)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "crop":
        template_dir = resolve_template_dir(Path(args.templates_dir), args.profile)
        return run_crop_gui(Path(args.image), template_dir)
    if args.command == "scan":
        return cmd_scan(args)
    if args.command == "capture":
        return cmd_capture(args)
    if args.command == "list-templates":
        return cmd_list_templates(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
