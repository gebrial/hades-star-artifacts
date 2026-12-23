#!/usr/bin/env python3
"""Generate docs/og-preview.png (1200x630) for Discord/Twitter/Open Graph cards."""

from __future__ import annotations

import math
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = (
        [
            "C:/Windows/Fonts/segoeuib.ttf",
            "C:/Windows/Fonts/arialbd.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        ]
        if bold
        else [
            "C:/Windows/Fonts/segoeui.ttf",
            "C:/Windows/Fonts/arial.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
        ]
    )
    for c in candidates:
        try:
            return ImageFont.truetype(c, size)
        except Exception:
            pass
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def load_mono(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for c in [
        "C:/Windows/Fonts/consola.ttf",
        "C:/Windows/Fonts/cour.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        "/System/Library/Fonts/Menlo.ttc",
    ]:
        try:
            return ImageFont.truetype(c, size)
        except Exception:
            pass
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    out_path = root / "docs" / "og-preview.png"

    w, h = 1200, 630
    img = Image.new("RGB", (w, h), (11, 16, 25))
    draw = ImageDraw.Draw(img)

    for y in range(h):
        t = y / h
        r = int(19 * (1 - t) + 11 * t)
        g = int(32 * (1 - t) + 16 * t)
        b = int(56 * (1 - t) + 25 * t)
        draw.line([(0, y), (w, y)], fill=(r, g, b))

    draw.rounded_rectangle([36, 36, w - 36, h - 36], radius=24, fill=(19, 28, 43), outline=(38, 54, 79), width=2)

    cx, cy, rad = 112, 126, 42
    pts = [
        (cx + rad * math.cos(math.radians(60 * i - 90)), cy + rad * math.sin(math.radians(60 * i - 90)))
        for i in range(6)
    ]
    draw.polygon(pts, fill=(16, 28, 46), outline=(77, 208, 225), width=4)
    draw.ellipse([cx - 18, cy - 18, cx + 18, cy + 18], outline=(255, 213, 79), width=3)
    draw.ellipse([cx - 6, cy - 6, cx + 6, cy + 6], fill=(91, 228, 155))

    f_title = load_font(44, bold=True)
    f_sub = load_font(24, bold=False)
    f_pill = load_font(19, bold=True)
    f_mono = load_mono(21)
    f_small = load_font(19, bold=False)

    draw.text((178, 86), "Hades' Star: Dark Nebula", fill=(77, 208, 225), font=f_sub)
    draw.text((178, 118), "Artifact Scanner", fill=(230, 238, 251), font=f_title)
    draw.text((76, 198), "Turn Shipments & Storage Station screenshots", fill=(160, 182, 214), font=f_sub)
    draw.text((76, 232), "into clean Discord trade lists in seconds.", fill=(160, 182, 214), font=f_sub)

    pills = [
        ("Levels 1-12", (77, 208, 225)),
        ("Boost %", (91, 228, 155)),
        ("Light & Dark QS Tech", (255, 213, 79)),
        ("100% In-Browser", (124, 156, 255)),
    ]
    px, py = 76, 296
    for label, col in pills:
        bbox = draw.textbbox((0, 0), label, font=f_pill)
        tw = bbox[2] - bbox[0]
        pw = tw + 34
        if px + pw > 610:
            px = 76
            py += 50
        draw.rounded_rectangle([px, py, px + pw, py + 38], radius=19, fill=(26, 38, 57), outline=col, width=2)
        draw.text((px + 17, py + 7), label, fill=col, font=f_pill)
        px += pw + 12

    rx0, ry0, rx1, ry1 = 640, 88, 1124, 540
    draw.rounded_rectangle([rx0, ry0, rx1, ry1], radius=16, fill=(26, 34, 48), outline=(52, 72, 102), width=2)
    draw.text((rx0 + 24, ry0 + 20), "DISCORD TRADE POST", fill=(142, 163, 196), font=f_pill)
    draw.line([(rx0 + 24, ry0 + 54), (rx1 - 24, ry0 + 54)], fill=(45, 62, 88), width=1)

    lines = [
        ("WTS Artifacts (16)", (230, 238, 251)),
        ("", (0, 0, 0)),
        ("Lvl 11", (255, 255, 255)),
        ("  1x Drone  +360%  Dark Cerberus", (255, 167, 64)),
        ("  1x Drone  +360%  Dark Decoy", (255, 167, 64)),
        ("  1x Weapon +258%", (255, 120, 160)),
        ("  1x Shield +258%", (77, 208, 225)),
        ("", (0, 0, 0)),
        ("Lvl 10", (255, 255, 255)),
        ("  2x Shield +358%", (77, 208, 225)),
        ("  2x Combat +358%", (91, 228, 155)),
        ("", (0, 0, 0)),
        ("Lvl 9", (255, 255, 255)),
        ("  3x Drone  +258%", (255, 167, 64)),
        ("  2x Miner  +258%", (190, 145, 255)),
    ]
    ly = ry0 + 70
    for txt, col in lines:
        if txt:
            draw.text((rx0 + 24, ly), txt, fill=col, font=f_mono)
        ly += 24 if txt else 10

    draw.text((76, 514), "www.gebrial.ca/hades-star-artifacts", fill=(142, 163, 196), font=f_small)

    img.save(out_path, format="PNG", optimize=True)
    print(f"Saved {out_path} ({img.size[0]}x{img.size[1]}, {out_path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
