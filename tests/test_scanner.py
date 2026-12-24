from __future__ import annotations

import tempfile
import unittest
from collections import Counter
from pathlib import Path

import numpy as np

import hs_arts

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SAMPLES_DIR = PROJECT_ROOT / "samples"
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
QS_ICONS_DIR = PROJECT_ROOT / "qs_icons"


class TestDarkNebulaScanner(unittest.TestCase):
    def test_stacked_shipment_labels(self) -> None:
        for filename in ("stacked-shipments.png", "shipments-panel.png", "desktop-shipments.png"):
            with self.subTest(filename=filename):
                image = hs_arts.read_image_bgr(FIXTURES_DIR / filename)
                _, detections = hs_arts.parse_shipments_screenshot(image, [])
                self.assertEqual(
                    [detection.artifact for detection in detections],
                    [hs_arts.ArtifactKey("Transport", 11, 358, None, None)] * 2,
                )

    def test_desktop_storage_ignores_map_graphics(self) -> None:
        expected_types = ["Combat", "Combat", "Weapon", "Weapon", "Combat", "Weapon", "Combat", "Miner"]
        for filename, scale in (
            ("desktop-storage.png", 1),
            ("desktop-storage-second-view.png", 1),
            ("desktop-storage-third-view.png", 1),
            ("desktop-storage-third-view.png", 0.9),
        ):
            with self.subTest(filename=filename, scale=scale):
                image = hs_arts.read_image_bgr(FIXTURES_DIR / filename)
                if scale != 1:
                    image = hs_arts.cv2.resize(
                        image, None, fx=scale, fy=scale, interpolation=hs_arts.cv2.INTER_AREA
                    )
                station, detections = hs_arts.parse_shipments_screenshot(image, [])
                self.assertEqual(station, "Artifact Storage Station")
                self.assertEqual(
                    [detection.artifact for detection in detections],
                    [hs_arts.ArtifactKey(artifact_type, 11, 358, None, None) for artifact_type in expected_types],
                )

    def test_timed_artifact_cards(self) -> None:
        image = hs_arts.read_image_bgr(FIXTURES_DIR / "timed-artifact-cards.png")
        _, detections = hs_arts.parse_shipments_screenshot(image, hs_arts.load_qs_icons(QS_ICONS_DIR))
        self.assertEqual(
            [detection.artifact for detection in detections],
            [
                hs_arts.ArtifactKey("Drone", 11, 360, "Dark", "Decoy Drone"),
                hs_arts.ArtifactKey("Shield", 11, 358, None, None),
                hs_arts.ArtifactKey("Shield", 10, 358, None, None),
            ],
        )

    def test_artifact_container_uses_its_own_title(self) -> None:
        image = hs_arts.read_image_bgr(FIXTURES_DIR / "artifact-container.png")
        station, detections = hs_arts.parse_shipments_screenshot(image, [])
        self.assertEqual(station, "Artifact Container")
        self.assertEqual(
            [detection.artifact for detection in detections],
            [
                hs_arts.ArtifactKey(artifact_type, 11, 358, None, None)
                for artifact_type in ("Combat", "Drone", "Combat", "Miner", "Shield", "Miner", "Shield", "Shield")
            ],
        )
        self.assertTrue(all(detection.planet == station for detection in detections))

    def test_multi_factor_level_resolution(self) -> None:
        # Both agree
        self.assertEqual(hs_arts.resolve_shipment_level(9, 8), 9)
        self.assertEqual(hs_arts.resolve_shipment_level(11, 40), 11)
        # OCR misreads dim 'LEVEL 11' as '1', but '40 tons' uniquely proves Level 11
        self.assertEqual(hs_arts.resolve_shipment_level(1, 40), 11)
        # Missing OCR recovered from unique weight across levels 1..12
        self.assertEqual(hs_arts.resolve_shipment_level(0, 1), 1)
        self.assertEqual(hs_arts.resolve_shipment_level(0, 5), 6)
        self.assertEqual(hs_arts.resolve_shipment_level(0, 7), 8)
        self.assertEqual(hs_arts.resolve_shipment_level(0, 50), 12)
        # Shared 2 tons (Lvl 2 vs 3) trusts OCR
        self.assertEqual(hs_arts.resolve_shipment_level(2, 2), 2)
        self.assertEqual(hs_arts.resolve_shipment_level(3, 2), 3)

    def test_format_discord_message(self) -> None:
        counts = Counter(
            {
                hs_arts.ArtifactKey("Drone", 11, 360, "Dark", "Decoy Drone"): 2,
                hs_arts.ArtifactKey("Weapon", 11, 258, None, None): 1,
                hs_arts.ArtifactKey("Combat", 10, 358, "Light", "Delta Rocket"): 1,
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
        self.assertIn("• **Lvl 11:** 1x Weapon (+258%), 2x Drone (+360%, Dark QS: Decoy Drone)", msg)
        self.assertIn("• **Lvl 10:** 1x Combat (+358%, Light QS: Delta Rocket)", msg)
        self.assertIn("• **Lvl 9:** 3x Miner (+258%)", msg)
        self.assertIn("**[WTB]** Lvl 11 Weapon", msg)

    def test_format_discord_groups_nearby_boosts(self) -> None:
        counts = Counter({
            hs_arts.ArtifactKey("Weapon", 11, 99, None, None): 1,
            hs_arts.ArtifactKey("Weapon", 11, 100, None, None): 2,
            hs_arts.ArtifactKey("Weapon", 11, 120, None, None): 3,
            hs_arts.ArtifactKey("Weapon", 11, 110, "Light", "Laser"): 1,
        })
        for style in ("compact", "scannable", "table"):
            with self.subTest(style=style):
                msg = hs_arts.format_discord_message(counts, style=style)
                self.assertIn("+100%–+120%", msg)
                self.assertRegex(msg, r"5[x\u00d7].*\+100%\u2013\+120%")
                self.assertIn("+99%", msg)
                self.assertIn("+110%", msg)
                self.assertEqual(msg.count("Weapon"), 3)

    def test_research_station_all_eight_qs_badges(self) -> None:
        rs_path = SAMPLES_DIR / "23306_research_station.png"
        if not (rs_path.exists() and (QS_ICONS_DIR / "manifest.json").exists()):
            self.skipTest("Sample screenshots or synced qs_icons not present")

        templates = hs_arts.load_qs_icons(QS_ICONS_DIR)
        rs = hs_arts.read_image_bgr(rs_path)

        expected = [
            # (x, y, expected_polarity, expected_tech, artifact_type)
            (177, 629, "Dark", "Hydro Rocket", "Miner"),
            (371, 629, "Light", "Decoy Drone", "Drone"),
            (565, 629, "Dark", "Omega Shield", "Shield"),
            (759, 629, "Light", "Rocket Launcher", "Weapon"),
            (177, 986, "Dark", "Mirror Shield", "Shield"),
            (371, 986, "Dark", "Delta Rocket", "Combat"),
            (565, 986, "Light", "Crunch", "Miner"),
            (759, 986, "Light", "Laser", "Weapon"),
        ]
        for x, y, exp_pol, exp_tech, art_type in expected:
            patch = rs[y : y + 40, x : x + 40]
            pol = hs_arts.infer_badge_polarity(patch)
            self.assertEqual(pol, exp_pol, f"Wrong polarity at ({x},{y})")
            tech, score = hs_arts.match_qs_tech(patch, pol, templates, artifact_type=art_type)
            self.assertEqual(tech, exp_tech, f"Wrong tech at ({x},{y}), score={score:.3f}")

    def test_real_android_planet_screenshots(self) -> None:
        arrakis = SAMPLES_DIR / "23305_arrakis.png"
        arrakis_1 = SAMPLES_DIR / "23304_arrakis_1.png"
        gauss_1 = SAMPLES_DIR / "23303_gauss_1.png"
        if not (arrakis.exists() and arrakis_1.exists() and gauss_1.exists() and (QS_ICONS_DIR / "manifest.json").exists()):
            self.skipTest("Sample screenshots or synced qs_icons not present")

        templates = hs_arts.load_qs_icons(QS_ICONS_DIR)

        with tempfile.TemporaryDirectory() as tmp:
            unknown_dir = Path(tmp) / "unknown"
            cache: list[tuple[str, np.ndarray, Path]] = []

            # 1a - Arrakis: 6 artifacts, none QS boosted
            _, d1 = hs_arts.parse_shipments_screenshot(
                hs_arts.read_image_bgr(arrakis), templates, unknown_dir=unknown_dir, unknown_cache=cache
            )
            self.assertEqual(
                [(d.artifact.artifact_type, d.artifact.level, d.artifact.boost_pct, d.artifact.qs_polarity, d.artifact.qs_tech) for d in d1],
                [
                    ("Miner", 9, 258, None, None),
                    ("Combat", 9, 258, None, None),
                    ("Drone", 9, 258, None, None),
                    ("Combat", 10, 358, None, None),
                    ("Shield", 10, 358, None, None),
                    ("Weapon", 11, 258, None, None),
                ],
            )

            # 1a - Arrakis I: 3 artifacts, row 3 is Dark QS Cerberus Drone (+360%)
            _, d2 = hs_arts.parse_shipments_screenshot(
                hs_arts.read_image_bgr(arrakis_1), templates, unknown_dir=unknown_dir, unknown_cache=cache
            )
            self.assertEqual(
                [(d.artifact.artifact_type, d.artifact.level, d.artifact.boost_pct, d.artifact.qs_polarity, d.artifact.qs_tech) for d in d2],
                [
                    ("Miner", 9, 258, None, None),
                    ("Miner", 11, 258, None, None),
                    ("Drone", 11, 360, "Dark", "Cerberus Drone"),
                ],
            )

            # 1f - Gauss I: 3 artifacts, row 3 is Dark QS Decoy Drone (+360%)
            _, d3 = hs_arts.parse_shipments_screenshot(
                hs_arts.read_image_bgr(gauss_1), templates, unknown_dir=unknown_dir, unknown_cache=cache
            )
            self.assertEqual(
                [(d.artifact.artifact_type, d.artifact.level, d.artifact.boost_pct, d.artifact.qs_polarity, d.artifact.qs_tech) for d in d3],
                [
                    ("Drone", 9, 258, None, None),
                    ("Shield", 11, 258, None, None),
                    ("Drone", 11, 360, "Dark", "Decoy Drone"),
                ],
            )

            # Artifact Storage Station: 4 stored artifacts (Shield L10 +358%, Drone L9 +258%, Combat L9 +258%, Combat L10 +358%)
            storage = SAMPLES_DIR / "23309_storage_station.png"
            if storage.exists():
                pl, d4 = hs_arts.parse_shipments_screenshot(
                    hs_arts.read_image_bgr(storage), templates, unknown_dir=unknown_dir, unknown_cache=cache
                )
                self.assertEqual(pl, "Artifact Storage Station")
                self.assertEqual(
                    [(d.artifact.artifact_type, d.artifact.level, d.artifact.boost_pct, d.artifact.qs_polarity) for d in d4],
                    [
                        ("Shield", 10, 358, None),
                        ("Drone", 9, 258, None),
                        ("Combat", 9, 258, None),
                        ("Combat", 10, 358, None),
                    ],
                )


            # Artifact Storage Station (scrolled with 2 QS-boosted Drone 11s on row 2)
            storage_scrolled = SAMPLES_DIR / "23311_storage_scrolled.png"
            if storage_scrolled.exists():
                pl, d5 = hs_arts.parse_shipments_screenshot(
                    hs_arts.read_image_bgr(storage_scrolled), templates, unknown_dir=unknown_dir, unknown_cache=cache
                )
                self.assertEqual(pl, "Artifact Storage Station")
                self.assertEqual(
                    [(d.artifact.artifact_type, d.artifact.level, d.artifact.boost_pct, d.artifact.qs_polarity, d.artifact.qs_tech) for d in d5],
                    [
                        ("Shield", 10, 358, None, None),
                        ("Drone", 9, 258, None, None),
                        ("Combat", 9, 258, None, None),
                        ("Combat", 10, 358, None, None),
                        ("Drone", 11, 360, "Dark", "Decoy Drone"),
                        ("Drone", 11, 360, "Dark", "Cerberus Drone"),
                    ],
                )


if __name__ == "__main__":
    unittest.main()
