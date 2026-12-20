from __future__ import annotations

import json
import tempfile
import unittest
from collections import Counter
from pathlib import Path

import cv2
import numpy as np

import hs_arts


def make_icon(kind: str, level: int, dark: bool = False, size: int = 48) -> np.ndarray:
    """Create a deterministic synthetic artifact icon (BGR) for testing."""
    img = np.full((size, size, 3), (28, 22, 18), dtype=np.uint8)
    center = (size // 2, size // 2 - 4)

    if kind == "orb":
        color = (180, 50, 210) if dark else (40, 200, 245)  # Purple vs Gold (BGR)
        cv2.circle(img, center, 13, color, -1, cv2.LINE_AA)
        cv2.circle(img, center, 13, (255, 255, 255), 1, cv2.LINE_AA)
    elif kind == "tet":
        color = (190, 60, 170) if dark else (245, 200, 40)  # Dark purple vs Cyan (BGR)
        pts = np.array(
            [[size // 2, 6], [size // 2 - 14, 30], [size // 2 + 14, 30]],
            dtype=np.int32,
        )
        cv2.fillPoly(img, [pts], color, cv2.LINE_AA)
        cv2.polylines(img, [pts], True, (255, 255, 255), 1, cv2.LINE_AA)
    else:  # cry
        color = (150, 40, 220) if dark else (230, 90, 210)
        pts = np.array(
            [[size // 2, 5], [size // 2 + 12, 18], [size // 2, 31], [size // 2 - 12, 18]],
            dtype=np.int32,
        )
        cv2.fillPoly(img, [pts], color, cv2.LINE_AA)
        cv2.polylines(img, [pts], True, (255, 255, 255), 1, cv2.LINE_AA)

    cv2.putText(
        img,
        str(level),
        (size // 2 - 10, size - 4),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.45,
        (240, 240, 240),
        1,
        cv2.LINE_AA,
    )
    return img


def place_icon(canvas: np.ndarray, icon: np.ndarray, x: int, y: int) -> None:
    h, w = icon.shape[:2]
    canvas[y : y + h, x : x + w] = icon


class TestHadesStarScanner(unittest.TestCase):
    def test_parse_artifact_label(self) -> None:
        self.assertEqual(hs_arts.parse_artifact_label("orb10"), hs_arts.ArtifactKey(False, "orb", 10))
        self.assertEqual(hs_arts.parse_artifact_label("tet9_v2"), hs_arts.ArtifactKey(False, "tet", 9))
        self.assertEqual(hs_arts.parse_artifact_label("crystal11"), hs_arts.ArtifactKey(False, "cry", 11))
        self.assertEqual(hs_arts.parse_artifact_label("dorb10"), hs_arts.ArtifactKey(True, "orb", 10))
        self.assertEqual(hs_arts.parse_artifact_label("dark_tet12_mobile"), hs_arts.ArtifactKey(True, "tet", 12))
        self.assertEqual(hs_arts.parse_artifact_label("dcry8"), hs_arts.ArtifactKey(True, "cry", 8))

    def test_scan_counts_and_color_discrimination(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            tdir = tmp_path / "templates" / "steam"
            tdir.mkdir(parents=True)

            orb10 = make_icon("orb", 10, dark=False)
            dorb10 = make_icon("orb", 10, dark=True)
            tet10 = make_icon("tet", 10, dark=False)
            cry9 = make_icon("cry", 9, dark=False)

            hs_arts.write_image_bgr(tdir / "orb10.png", orb10)
            hs_arts.write_image_bgr(tdir / "dorb10.png", dorb10)
            hs_arts.write_image_bgr(tdir / "tet10.png", tet10)
            hs_arts.write_image_bgr(tdir / "cry9.png", cry9)

            templates = hs_arts.load_templates(tdir)
            self.assertEqual(len(templates), 4)

            # Build a fake planet screenshot with 3x orb10, 2x dorb10, 1x tet10, 2x cry9
            canvas = np.full((300, 500, 3), (20, 16, 14), dtype=np.uint8)
            place_icon(canvas, orb10, 20, 20)
            place_icon(canvas, orb10, 80, 20)
            place_icon(canvas, orb10, 140, 20)
            place_icon(canvas, dorb10, 200, 20)
            place_icon(canvas, dorb10, 260, 20)
            place_icon(canvas, tet10, 20, 120)
            place_icon(canvas, cry9, 80, 120)
            place_icon(canvas, cry9, 140, 120)

            detections = hs_arts.scan_image(
                canvas,
                templates,
                threshold=0.85,
                scales=(0.95, 1.0, 1.05),
            )
            counts = Counter(d.artifact for d in detections)

            self.assertEqual(counts[hs_arts.ArtifactKey(False, "orb", 10)], 3)
            self.assertEqual(counts[hs_arts.ArtifactKey(True, "orb", 10)], 2)
            self.assertEqual(counts[hs_arts.ArtifactKey(False, "tet", 10)], 1)
            self.assertEqual(counts[hs_arts.ArtifactKey(False, "cry", 9)], 2)
            self.assertEqual(len(detections), 8)

            # Verify ROI restriction (top half only -> 3x orb10 + 2x dorb10 = 5)
            roi_dets = hs_arts.scan_image(canvas, templates, threshold=0.85, roi="0,0,1.0,0.4")
            self.assertEqual(len(roi_dets), 5)

    def test_format_discord_message(self) -> None:
        counts = Counter(
            {
                hs_arts.ArtifactKey(False, "orb", 10): 5,
                hs_arts.ArtifactKey(False, "tet", 10): 3,
                hs_arts.ArtifactKey(True, "orb", 10): 4,
            }
        )
        msg = hs_arts.format_discord_message(
            counts,
            style="compact",
            want="RS10 Tet (1:1)",
            ign="Commander",
        )
        self.assertIn("**[WTS] Artifacts (12 total)** — IGN: `Commander`", msg)
        self.assertIn("• **RS10:** 5x Orb, 3x Tet", msg)
        self.assertIn("• **DRS10:** 4x Dark Orb", msg)
        self.assertIn("**[WTB]** RS10 Tet (1:1)", msg)

    def test_cli_scan_json_and_debug(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            tdir = tmp_path / "templates" / "mobile"
            sdir = tmp_path / "shots"
            ddir = tmp_path / "debug"
            tdir.mkdir(parents=True)
            sdir.mkdir(parents=True)

            orb11 = make_icon("orb", 11, dark=False)
            hs_arts.write_image_bgr(tdir / "orb11.png", orb11)

            shot1 = np.full((200, 300, 3), (20, 16, 14), dtype=np.uint8)
            place_icon(shot1, orb11, 30, 30)
            place_icon(shot1, orb11, 100, 30)
            hs_arts.write_image_bgr(sdir / "planet1.png", shot1)

            import io
            from contextlib import redirect_stdout

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = hs_arts.main(
                    [
                        "scan",
                        str(sdir),
                        "--profile",
                        "mobile",
                        "--templates-dir",
                        str(tmp_path / "templates"),
                        "--debug-dir",
                        str(ddir),
                        "--no-copy",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            data = json.loads(buf.getvalue())
            self.assertEqual(data["total"], 2)
            self.assertEqual(data["counts"], {"orb11": 2})
            self.assertTrue((ddir / "debug_planet1.png").exists())


if __name__ == "__main__":
    unittest.main()
