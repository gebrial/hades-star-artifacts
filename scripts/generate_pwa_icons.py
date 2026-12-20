#!/usr/bin/env python3
"""Generate crisp supersampled PWA icons (192x192, 512x512, 180x180) in docs/."""

from __future__ import annotations

import math
from pathlib import Path
from PIL import Image, ImageDraw


def render_icon(size: int) -> Image.Image:
    ss = 4
    s = size * ss
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Dark-space gradient background
    for y in range(s):
        t = y / s
        r = int(19 * (1 - t) + 11 * t)
        g = int(32 * (1 - t) + 16 * t)
        b = int(56 * (1 - t) + 25 * t)
        draw.line([(0, y), (s, y)], fill=(r, g, b, 255))

    # Centered hexagonal artifact emblem (safe for maskable icon padding: ~64% inner area)
    cx, cy = s / 2, s / 2
    rad = s * 0.30
    pts = [
        (cx + rad * math.cos(math.radians(60 * i - 90)), cy + rad * math.sin(math.radians(60 * i - 90)))
        for i in range(6)
    ]
    draw.polygon(pts, fill=(16, 28, 46, 255), outline=(77, 208, 225, 255), width=max(2, int(s * 0.042)))

    # Inner gold ring
    ring_r = s * 0.145
    draw.ellipse(
        [cx - ring_r, cy - ring_r, cx + ring_r, cy + ring_r],
        outline=(255, 213, 79, 255),
        width=max(2, int(s * 0.030)),
    )

    # 3 Lvl-11 glowing corner orbs (12h, 4h, 8h)
    orb_ring = rad * 0.90
    orb_r = s * 0.036
    for deg, col in [(0, (77, 208, 225, 255)), (120, (255, 213, 79, 255)), (240, (255, 213, 79, 255))]:
        rad_a = math.radians(deg - 90)
        ox = cx + orb_ring * math.cos(rad_a)
        oy = cy + orb_ring * math.sin(rad_a)
        draw.ellipse([ox - orb_r, oy - orb_r, ox + orb_r, oy + orb_r], fill=col)

    # Center mint dot
    dot_r = s * 0.048
    draw.ellipse([cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r], fill=(91, 228, 155, 255))

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main() -> int:
    docs_dir = Path(__file__).resolve().parent.parent / "docs"
    for name, sz in [("icon-192.png", 192), ("icon-512.png", 512), ("apple-touch-icon.png", 180)]:
        out = docs_dir / name
        render_icon(sz).save(out, format="PNG", optimize=True)
        print(f"Saved {out.name} ({sz}x{sz}, {out.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
