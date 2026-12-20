# Hades' Star: Dark Nebula — Artifact Scanner (`hs_arts.py`)

Lightweight local tool that reads **Shipments** screenshots (Android or Steam) using RapidOCR + OpenCV and generates a ready-to-paste Discord trade message.

### What it extracts per artifact
- **Artifact type:** Miner, Combat, Drone, Shield, Weapon, etc.
- **Artifact level:** Level 9, 10, 11, ...
- **Boost percentage:** `+258%`, `+358%`, `+360%`, ...
- **QS Boost & Polarity:** Automatically detects whether an artifact is QS-boosted and whether it's **Light QS** (white badge) or **Dark QS** (black badge).
- **Specific QS Tech:** Matches the badge's polarity-invariant silhouette against `qs_icons/`—so **one template matches both Light and Dark versions** of the same tech. Any unrecognized badge is automatically cropped to `qs_icons/unknown/` so you can name it once.

---

## Setup

```powershell
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt
```

## Usage

### 1. Scan a folder or list of screenshots (Android or Steam)
```powershell
.\.venv\Scripts\python.exe hs_arts.py scan path\to\screenshots\ --want "Lvl 11 Weapon (1:1)" -v --debug-dir debug_out
```
- Prints a per-planet breakdown (`-v`) and the combined Discord trade post, and copies the Discord post straight to your clipboard.
- `--debug-dir debug_out` writes annotated images showing every detected row and QS badge.
- `--style detailed` switches from compact per-level lines to bulleted sub-items.
- `--json` outputs structured JSON.

### 2. Live Steam capture mode
Click through your planets' **Shipments** panels in Steam without saving screenshots manually:
```powershell
.\.venv\Scripts\python.exe hs_arts.py capture --want "Lvl 11 Weapon (1:1)"
```
- Press **Enter** on each planet to capture & count it.
- Type `u` + Enter to undo the last capture.
- Type `d` + Enter when done -> copies the final Discord trade message to your clipboard.

### 3. Naming QS tech icons (one-time per tech)
Whenever the scanner sees a QS tech icon it hasn't learned yet, it saves the cropped badge to `qs_icons/unknown/unknown_N_*.png`. Name it once with:
```powershell
.\.venv\Scripts\python.exe hs_arts.py label-badge qs_icons\unknown\unknown_1_dark.png "Shield Drone" --delete-source
```
You can also pre-populate `qs_icons/` directly from a Research Station screenshot using the interactive cropper:
```powershell
.\.venv\Scripts\python.exe hs_arts.py crop-qs samples\23306_research_station.png
```
Because silhouette matching is polarity-invariant, cropping a **Light** badge from your Research Station automatically recognizes the **Dark** version of that same tech on Shipments (and vice versa).
