from __future__ import annotations

import json
import tempfile
import unittest
from collections import Counter
from pathlib import Path

import cv2
import numpy as np

import hs_arts

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SAMPLES_DIR = PROJECT_ROOT / "samples"


class TestDarkNebulaScanner(unittest.TestCase):
    def test_format_discord_message(self) -> None:
        counts = Counter(
            {
                hs_arts.ArtifactKey("Drone", 11, 360, "Dark", "Stealth"): 2,
                hs_arts.ArtifactKey("Weapon", 11, 258, None, None): 1,
                hs_arts.ArtifactKey("Combat", 10, 358, "Light", "Laser"): 1,
                hs_arts.ArtifactKey("Miner", 9, 258, None, None): 3,
            }
        )
        msg = hs_arts.format_discord_message(
            counts,
            style="compact",
            want="Lvl 11 Weapon",
            ign="Arrakis",
        )
        self.assertIn("**[WTS] Artifacts (7 total)** — IGN: `Arrakis`", msg)
        self.assertIn("• **Lvl 11:** 2x Drone (+360%, Dark QS: Stealth), 1x Weapon (+258%)", msg)
        self.assertIn("• **Lvl 10:** 1x Combat (+358%, Light QS: Laser)", msg)
        self.assertIn("• **Lvl 9:** 3x Miner (+258%)", msg)
        self.assertIn("**[WTB]** Lvl 11 Weapon", msg)

    def test_cross_polarity_badge_silhouette(self) -> None:
        rs_path = SAMPLES_DIR / "23306_research_station.png"
        gauss_path = SAMPLES_DIR / "23303_gauss_1.png"
        if not (rs_path.exists() and gauss_path.exists()):
            self.skipTest("Sample screenshots not present")

        rs = hs_arts.read_image_bgr(rs_path)
        gauss = hs_arts.read_image_bgr(gauss_path)

        # Light QS badge from Research Station slot 2 vs Dark QS badge from Gauss I row 3
        light_badge = rs[629:669, 371:411]
        dark_badge = gauss[808:848, 538:578]

        self.assertEqual(hs_arts.infer_badge_polarity(light_badge), "Light")
        self.assertEqual(hs_arts.infer_badge_polarity(dark_badge), "Dark")

        with tempfile.TemporaryDirectory() as tmp:
            icons_dir = Path(tmp)
            hs_arts.write_image_bgr(icons_dir / "test_drone_tech.png", light_badge)
            templates = hs_arts.load_qs_icons(icons_dir)
            matched, score = hs_arts.match_qs_tech(dark_badge, "Dark", templates, threshold=0.68)
            self.assertEqual(matched, "Test Drone Tech")
            self.assertGreaterEqual(score, 0.75)

    def test_real_android_planet_screenshots(self) -> None:
        arrakis = SAMPLES_DIR / "23305_arrakis.png"
        arrakis_1 = SAMPLES_DIR / "23304_arrakis_1.png"
        gauss_1 = SAMPLES_DIR / "23303_gauss_1.png"
        if not (arrakis.exists() and arrakis_1.exists() and gauss_1.exists()):
            self.skipTest("Sample screenshots not present")

        with tempfile.TemporaryDirectory() as tmp:
            unknown_dir = Path(tmp) / "unknown"
            cache: list[tuple[str, np.ndarray, Path]] = []

            # 1a - Arrakis: 6 artifacts, none QS boosted
            p1, d1 = hs_arts.parse_shipments_screenshot(
                hs_arts.read_image_bgr(arrakis), [], unknown_dir=unknown_dir, unknown_cache=cache
            )
            self.assertEqual(len(d1), 6)
            self.assertEqual(
                [(d.artifact.artifact_type, d.artifact.level, d.artifact.boost_pct, d.artifact.qs_polarity) for d in d1],
                [
                    ("Miner", 9, 258, None),
                    ("Combat", 9, 258, None),
                    ("Drone", 9, 258, None),
                    ("Combat", 10, 358, None),
                    ("Shield", 10, 358, None),
                    ("Weapon", 11, 258, None),
                ],
            )

            # 1a - Arrakis I: 3 artifacts, row 3 is Dark QS Drone 11 (+360%)
            p2, d2 = hs_arts.parse_shipments_screenshot(
                hs_arts.read_image_bgr(arrakis_1), [], unknown_dir=unknown_dir, unknown_cache=cache
            )
            self.assertEqual(len(d2), 3)
            self.assertEqual(
                [(d.artifact.artifact_type, d.artifact.level, d.artifact.boost_pct, d.artifact.qs_polarity) for d in d2],
                [
                    ("Miner", 9, 258, None),
                    ("Miner", 11, 258, None),
                    ("Drone", 11, 360, "Dark"),
                ],
            )

            # 1f - Gauss I: 3 artifacts, row 3 is Dark QS Drone 11 (+360%, different QS tech)
            p3, d3 = hs_arts.parse_shipments_screenshot(
                hs_arts.read_image_bgr(gauss_1), [], unknown_dir=unknown_dir, unknown_cache=cache
            )
            self.assertEqual(len(d3), 3)
            self.assertEqual(
                [(d.artifact.artifact_type, d.artifact.level, d.artifact.boost_pct, d.artifact.qs_polarity) for d in d3],
                [
                    ("Drone", 9, 258, None),
                    ("Shield", 11, 258, None),
                    ("Drone", 11, 360, "Dark"),
                ],
            )
            # The two Dark QS badges on Arrakis I and Gauss I are distinct techs
            self.assertNotEqual(d2[2].artifact.qs_tech, d3[2].artifact.qs_tech)


if __name__ == "__main__":
    unittest.main()
