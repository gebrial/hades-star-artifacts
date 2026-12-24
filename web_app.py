#!/usr/bin/env python3
"""
Web interface for Hades' Star: Dark Nebula Artifact Scanner.

Run locally (accessible on PC and on your phone over the same Wi-Fi):
    python web_app.py

Or with custom port:
    python web_app.py --port 8080
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import io
import os
import socket
from collections import Counter
from pathlib import Path

import cv2
import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse, JSONResponse
from PIL import Image

import hs_arts

PROJECT_ROOT = Path(__file__).resolve().parent
WEB_DIR = PROJECT_ROOT / "web"
QS_ICONS_DIR = PROJECT_ROOT / "qs_icons"

MAX_FILES = 25
MAX_FILE_BYTES = 15 * 1024 * 1024
MAX_IMAGE_PIXELS = 40_000_000
MAX_CONCURRENT_SCANS = 2

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
_SCAN_SEMAPHORE = asyncio.Semaphore(MAX_CONCURRENT_SCANS)

app = FastAPI(title="Hades' Star Artifact Scanner")

_QS_TEMPLATES: list[hs_arts.QsIconTemplate] | None = None


def get_qs_templates() -> list[hs_arts.QsIconTemplate]:
    global _QS_TEMPLATES
    if _QS_TEMPLATES is None:
        _QS_TEMPLATES = hs_arts.load_qs_icons(QS_ICONS_DIR)
    return _QS_TEMPLATES


def encode_debug_jpeg_data_url(img_bgr: np.ndarray, max_dim: int = 1200) -> str:
    h, w = img_bgr.shape[:2]
    if max(h, w) > max_dim:
        scale = max_dim / max(h, w)
        img_bgr = cv2.resize(
            img_bgr,
            (max(1, int(round(w * scale))), max(1, int(round(h * scale)))),
            interpolation=cv2.INTER_AREA,
        )
    ok, buf = cv2.imencode(".jpg", img_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 84])
    if not ok:
        return ""
    b64 = base64.b64encode(buf.tobytes()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}"


@app.get("/", response_class=HTMLResponse)
def index() -> HTMLResponse:
    html_path = WEB_DIR / "index.html"
    if not html_path.is_file():
        raise HTTPException(status_code=500, detail="web/index.html not found")
    return HTMLResponse(html_path.read_text(encoding="utf-8"))


@app.get("/api/health")
def health() -> dict:
    templates = get_qs_templates()
    return {
        "status": "ok",
        "qs_icons_loaded": len(templates),
        "qs_enabled_count": sum(1 for t in templates if t.qs_enabled),
    }


def _scan_single_bytes(
    filename: str,
    raw: bytes,
    qs_templates: list[hs_arts.QsIconTemplate],
    unknown_cache: list[tuple[str, np.ndarray, Path]],
    include_debug: bool,
) -> tuple[dict, Counter[hs_arts.ArtifactKey]]:
    # Validate image dimensions from headers BEFORE cv2.imdecode allocates pixel buffers
    try:
        with Image.open(io.BytesIO(raw)) as pil_im:
            w, h = pil_im.size
    except Image.DecompressionBombError:
        return (
            {
                "filename": filename,
                "error": "Image dimensions exceed maximum supported limit.",
                "planet": None,
                "count": 0,
                "artifacts": [],
                "debug_image": None,
            },
            Counter(),
        )
    except Exception:
        return (
            {
                "filename": filename,
                "error": "Could not decode image file.",
                "planet": None,
                "count": 0,
                "artifacts": [],
                "debug_image": None,
            },
            Counter(),
        )
    if w * h > MAX_IMAGE_PIXELS:
        return (
            {
                "filename": filename,
                "error": "Image dimensions exceed maximum supported limit.",
                "planet": None,
                "count": 0,
                "artifacts": [],
                "debug_image": None,
            },
            Counter(),
        )

    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        return (
            {
                "filename": filename,
                "error": "Could not decode image file.",
                "planet": None,
                "count": 0,
                "artifacts": [],
                "debug_image": None,
            },
            Counter(),
        )

    planet, detections = hs_arts.parse_shipments_screenshot(
        img,
        qs_templates,
        unknown_dir=None,
        unknown_cache=unknown_cache,
    )
    file_counts = Counter(d.artifact for d in detections)
    debug_url = encode_debug_jpeg_data_url(hs_arts.draw_debug_overlay(img, detections)) if include_debug else None
    report = {
        "filename": filename,
        "error": None,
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
            }
            for d in detections
        ],
        "debug_image": debug_url,
    }
    return report, file_counts


@app.post("/api/scan")
async def api_scan(
    files: list[UploadFile] = File(...),
    style: str = Form("scannable"),
    want: str = Form(""),
    ign: str = Form(""),
    note: str = Form(""),
    include_debug: bool = Form(True),
) -> JSONResponse:
    if not files:
        raise HTTPException(status_code=400, detail="Upload at least one screenshot.")
    if len(files) > MAX_FILES:
        raise HTTPException(status_code=400, detail=f"Too many files (max {MAX_FILES} per scan).")

    qs_templates = get_qs_templates()
    total_counts: Counter[hs_arts.ArtifactKey] = Counter()
    unknown_cache: list[tuple[str, np.ndarray, Path]] = []
    file_reports: list[dict] = []

    for upload in files:
        raw = await upload.read(MAX_FILE_BYTES + 1)
        if not raw:
            continue
        if len(raw) > MAX_FILE_BYTES:
            file_reports.append(
                {
                    "filename": upload.filename or "image",
                    "error": f"File exceeds {MAX_FILE_BYTES // (1024 * 1024)} MB limit.",
                    "planet": None,
                    "count": 0,
                    "artifacts": [],
                    "debug_image": None,
                }
            )
            continue

        async with _SCAN_SEMAPHORE:
            report, file_counts = await run_in_threadpool(
                _scan_single_bytes,
                upload.filename or "image",
                raw,
                qs_templates,
                unknown_cache,
                include_debug,
            )
        total_counts.update(file_counts)
        file_reports.append(report)

    want_clean = want.strip() or None
    ign_clean = ign.strip() or None
    note_clean = note.strip() or None
    style_clean = style if style in {"scannable", "table", "compact"} else "scannable"

    message = hs_arts.format_discord_message(
        total_counts,
        style=style_clean,
        want=want_clean,
        ign=ign_clean,
        note=note_clean,
    )

    aggregated = [
        {
            "type": art.artifact_type,
            "level": art.level,
            "boost_pct": art.boost_pct,
            "qs_polarity": art.qs_polarity,
            "qs_tech": art.qs_tech,
            "qty": qty,
        }
        for art, qty in sorted(total_counts.items(), key=lambda kv: kv[0].sort_key())
    ]

    return JSONResponse(
        {
            "total": sum(total_counts.values()),
            "discord_message": message,
            "aggregated": aggregated,
            "grouped_artifacts": [
                {
                    "type": art.artifact_type,
                    "level": art.level,
                    "boost": hs_arts.format_boost(art.boost_pct, lowest),
                    "qs_polarity": art.qs_polarity,
                    "qs_tech": art.qs_tech,
                    "qty": qty,
                }
                for art, lowest, qty in hs_arts.group_artifact_boosts(total_counts)
            ],
            "files": file_reports,
        }
    )


def get_lan_ip() -> str | None:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except Exception:
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description="Run Hades' Star Artifact Scanner web UI.")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1; pass 0.0.0.0 for LAN/Tailscale).")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")), help="Port (default: 8000).")
    args = parser.parse_args()

    print("\n=== Hades' Star Artifact Scanner Web UI ===")
    print(f"  On this PC:      http://localhost:{args.port}")
    if args.host in {"0.0.0.0", "::"}:
        lan_ip = get_lan_ip()
        if lan_ip:
            print(f"  On your phone:   http://{lan_ip}:{args.port}  (same Wi-Fi / Tailscale)")
    elif args.host in {"127.0.0.1", "localhost", "::1"}:
        print("  (Bound to loopback only; pass --host 0.0.0.0 for phone/LAN access.)")
    else:
        host_fmt = f"[{args.host}]" if ":" in args.host else args.host
        print(f"  Bound address:   http://{host_fmt}:{args.port}")
    print("  Press Ctrl+C to stop.\n")

    uvicorn.run(app, host=args.host, port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
