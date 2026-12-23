#!/usr/bin/env python3
"""
Download Hades' Star: Dark Nebula module icons and QS metadata from userXinos/HadesSpace
into qs_icons/ and build qs_icons/manifest.json.

Re-run this script anytime a game update adds new Quantum Star modules.
"""

from __future__ import annotations

import csv
import io
import json
import re
import urllib.error
import urllib.request
from pathlib import Path

RAW_BASE = "https://raw.githubusercontent.com/userXinos/HadesSpace/master"

# Map Hades' Star SlotType -> Artifact type shown on Shipments rows
SLOT_TO_ARTIFACT_TYPE = {
    "Mining": "Miner",
    "Miner": "Miner",
    "Support": "Combat",
    "Combat": "Combat",
    "Drone": "Drone",
    "Shield": "Shield",
    "Weapon": "Weapon",
    "Trade": "Transport",
}

DISPLAY_NAME_OVERRIDES = {
    "PlayerRocketLauncher": "Rocket Launcher",
    "CerbDrone": "Cerberus Drone",
    "EMP": "EMP",
    "EMPRocket": "EMP Rocket",
}


def fetch_text(rel_path: str) -> str:
    url = f"{RAW_BASE}/{rel_path}"
    with urllib.request.urlopen(url, timeout=20) as resp:
        return resp.read().decode("utf-8-sig")


def fetch_bytes(rel_path: str) -> bytes:
    url = f"{RAW_BASE}/{rel_path}"
    with urllib.request.urlopen(url, timeout=20) as resp:
        return resp.read()


def split_camel(name: str) -> str:
    if name in DISPLAY_NAME_OVERRIDES:
        return DISPLAY_NAME_OVERRIDES[name]
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", name)
    s = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", s)
    return s.strip()


def main() -> int:
    project_root = Path(__file__).resolve().parent.parent
    icons_dir = project_root / "qs_icons"
    icons_dir.mkdir(parents=True, exist_ok=True)

    print("Fetching module tables from userXinos/HadesSpace...")
    mods_rows = list(csv.DictReader(io.StringIO(fetch_text("parser/raw/modules.csv"))))
    light_rows = list(csv.DictReader(io.StringIO(fetch_text("parser/raw/light_modules.csv"))))
    dark_rows = list(csv.DictReader(io.StringIO(fetch_text("parser/raw/dark_modules.csv"))))

    light_qs = {r["Name"] for r in light_rows if r.get("Name") and r.get("EnableQuantum") == "1"}
    dark_qs = {r["Name"] for r in dark_rows if r.get("Name") and r.get("EnableQuantum") == "1"}

    entries: list[dict] = []
    seen_names: set[str] = set()
    expected_icons: set[str] = set()

    for row in mods_rows:
        name = (row.get("Name") or "").strip()
        if not name or name.startswith("#") or name in seen_names:
            continue
        icon = (row.get("Icon") or "").strip()
        slot_type = (row.get("SlotType") or "").strip()
        hide = (row.get("Hide") or "").strip() == "1"
        do_not_award = (row.get("DoNotAward") or "").strip() == "1"

        is_light_qs = name in light_qs
        is_dark_qs = name in dark_qs
        is_qs = is_light_qs or is_dark_qs

        # Include all player-awardable modules + all QS-enabled modules
        if not icon:
            continue
        if (hide or do_not_award) and not is_qs:
            continue

        seen_names.add(name)
        icon_file = f"{icon}.png"
        expected_icons.add(icon_file)
        dest = icons_dir / icon_file
        tmp_path: Path | None = None
        try:
            import tempfile
            data = fetch_bytes(f"src/img/game/Modules/{icon_file}")
            with tempfile.NamedTemporaryFile(dir=icons_dir, prefix=f".{icon_file}.", suffix=".tmp", delete=False) as tf:
                tf.write(data)
                tmp_path = Path(tf.name)
            tmp_path.replace(dest)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)
            if dest.is_file() and dest.stat().st_size > 0:
                print(f"  Download/write failed for {name} ({icon_file}): {exc} — keeping cached copy.")
            else:
                print(f"  Skipping {name} ({icon_file}): {exc}")
                continue

        entries.append(
            {
                "id": name,
                "name": split_camel(name),
                "icon": icon_file,
                "slot_type": slot_type,
                "artifact_type": SLOT_TO_ARTIFACT_TYPE.get(slot_type, slot_type),
                "light_qs": is_light_qs,
                "dark_qs": is_dark_qs,
            }
        )

    # Prune only stale upstream Mod_*_Icon.png files no longer in upstream metadata
    for old_png in icons_dir.glob("Mod_*_Icon.png"):
        if old_png.name not in expected_icons:
            old_png.unlink(missing_ok=True)

    manifest_path = icons_dir / "manifest.json"
    manifest_text = json.dumps({"source": "userXinos/HadesSpace", "modules": entries}, indent=2)
    manifest_path.write_text(manifest_text, encoding="utf-8")

    # Mirror icons + manifest + precomputed 32x32 silhouettes into docs/qs_icons/ for GitHub Pages
    docs_icons_dir = project_root / "docs" / "qs_icons"
    if (project_root / "docs").exists():
        import base64
        import sys
        sys.path.insert(0, str(project_root))
        import hs_arts

        docs_icons_dir.mkdir(parents=True, exist_ok=True)
        for old_png in docs_icons_dir.glob("Mod_*_Icon.png"):
            if old_png.name not in expected_icons:
                old_png.unlink(missing_ok=True)
        (docs_icons_dir / "manifest.json").write_text(manifest_text, encoding="utf-8")
        sil_entries = []
        for e in entries:
            src_png = icons_dir / e["icon"]
            if src_png.is_file():
                (docs_icons_dir / e["icon"]).write_bytes(src_png.read_bytes())
                sil = hs_arts.icon_file_to_silhouette(src_png)  # 32x32 float32 [0..1]
                u8 = (sil.clip(0.0, 1.0) * 255.0).round().astype("uint8").tobytes()
                sil_entries.append(
                    {
                        "id": e["id"],
                        "name": e["name"],
                        "artifact_type": e["artifact_type"],
                        "light_qs": e["light_qs"],
                        "dark_qs": e["dark_qs"],
                        "sil_b64": base64.b64encode(u8).decode("ascii"),
                    }
                )
        (docs_icons_dir / "silhouettes.json").write_text(
            json.dumps({"source": "userXinos/HadesSpace", "size": 32, "modules": sil_entries}),
            encoding="utf-8",
        )

    qs_count = sum(1 for e in entries if e["light_qs"] or e["dark_qs"])
    print(f"Synced {len(entries)} module icons ({qs_count} QS-enabled) to {icons_dir}")
    print("QS-enabled modules:")
    for e in entries:
        if e["light_qs"] or e["dark_qs"]:
            print(f"  - {e['name']:20s} ({e['artifact_type'] or 'Any':8s}) -> {e['icon']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
