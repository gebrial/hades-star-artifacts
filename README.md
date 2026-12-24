# Hades' Star: Dark Nebula — Artifact Scanner

![Hades' Star Artifact Scanner Preview](docs/og-preview.png)

**Live web app (100% in-browser):** https://www.gebrial.ca/hades-star-artifacts/

Lightweight tool that reads **Shipments** and **Artifact Storage Station** screenshots (Android or Steam) and generates a ready-to-paste Discord trade message.

### What it extracts per artifact
- **Artifact type:** Miner, Combat, Drone, Shield, Weapon, etc.
- **Artifact level:** Level 9, 10, 11, ...
- **Boost percentage:** `+258%`, `+358%`, `+360%`, ...
- **QS Boost & Polarity:** Automatically detects whether an artifact is QS-boosted and whether it's **Light QS** (white badge) or **Dark QS** (black badge).
- **Specific QS Tech:** Matches the badge's polarity-invariant silhouette against `qs_icons/`—so **one template matches both Light and Dark versions** of the same tech. Any unrecognized badge is automatically cropped to `qs_icons/unknown/` so you can name it once.

---

## Web UI — Static GitHub Pages (`docs/`)

The `docs/` folder is a **100% static, browser-only** version (no server required; images never leave your device):
- Uses **Tesseract.js (WebAssembly)** for OCR and pure HTML5 `<canvas>` math for QS badge polarity & 60-icon silhouette matching.
- Supports multi-file upload from your phone gallery, drag-and-drop, and `Ctrl+V` clipboard paste on PC/Steam.
- To publish on GitHub Pages: **Repository Settings → Pages → Source: GitHub Actions**. Each push to `main` is published once the scanner tests pass.
  - *Note:* GitHub Free only allows GitHub Pages on **public** repos (private repos require GitHub Pro, or you can deploy the `docs/` folder to Cloudflare Pages / Netlify for free).

## Web UI — Local Python Server (`web_app.py`)

If you want the faster **RapidOCR** backend (and access from your phone over home Wi-Fi without publishing anything):

```powershell
.\.venv\Scripts\python.exe web_app.py
# Or to also allow access from your phone over Wi-Fi / Tailscale:
.\.venv\Scripts\python.exe web_app.py --host 0.0.0.0
```
Open `http://localhost:8000` on your PC (or the printed `http://<LAN-IP>:8000` URL on your phone when using `--host 0.0.0.0`).

## Setup (CLI / Local Server)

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
- `--style table` or `--style compact` switches from the default `scannable` emoji list format.
- `--json` outputs structured JSON.

### 2. Live Steam capture mode
Click through your planets' **Shipments** panels in Steam without saving screenshots manually:
```powershell
.\.venv\Scripts\python.exe hs_arts.py capture --want "Lvl 11 Weapon (1:1)"
```
- Press **Enter** on each planet to capture & count it.
- Type `u` + Enter to undo the last capture.
- Type `d` + Enter when done -> copies the final Discord trade message to your clipboard.

### 3. QS tech icons (pre-bundled from HadesSpace!)
All 60 module icons (including all 12 Quantum Star modules) and metadata are pre-synced into `qs_icons/` from [userXinos/HadesSpace](https://userxinos.github.io/HadesSpace/). Because silhouette matching is polarity-invariant, each icon recognizes **both Light and Dark QS** versions automatically.

To refresh icons after a future game update:
```powershell
.\.venv\Scripts\python.exe scripts\sync_hadesspace_icons.py
```
If the scanner ever encounters a brand-new QS badge not yet in `qs_icons/`, it saves the crop to `qs_icons/unknown/` so you can name it with:
```powershell
.\.venv\Scripts\python.exe hs_arts.py label-badge qs_icons\unknown\unknown_1_dark.png "New Tech" --delete-source
```

## Scanner tests

The tests scan sample screenshots with the web app in headless Chrome. You need Windows, Node.js 24, Chrome or Edge, and an internet connection. There is nothing to install with npm.

```powershell
node tests/run_scanner_tests.mjs
```

To run them automatically before every push, turn on the Git hook once per clone:

```powershell
git config core.hooksPath .githooks
```

The hook tests the commits you are pushing, not your uncommitted changes, and stops the push if a test fails. In an emergency, skip it with `git push --no-verify`. Older branches that don't have the `.githooks` folder yet are pushed without a check.

GitHub also runs the tests on every push to `main` and on pull requests. The site updates only when they pass on the latest `main`; otherwise the current version stays up. In an emergency, go to **Actions → Scanner tests → Run workflow**, keep the branch on `main`, and tick the option to publish anyway.
