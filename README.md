# Hades' Star Artifact Scanner (`hs_arts.py`)

A lightweight, deterministic OpenCV tool for counting artifacts across multiple planet screenshots (Steam or mobile) and generating a ready-to-paste Discord trade message.

## Setup

```powershell
# Already set up in .venv, or recreate with:
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt
```

## Step 1: One-time template setup (per device)

Take 1–2 screenshots that show the artifact types/levels you usually trade, then run the interactive cropper:

```powershell
# For Steam screenshots:
.\.venv\Scripts\python.exe hs_arts.py crop path\to\steam_shot.png --profile steam

# For mobile screenshots:
.\.venv\Scripts\python.exe hs_arts.py crop path\to\mobile_shot.png --profile mobile
```

In the cropper window:
1. Drag a box tightly around an artifact icon **including its level badge**.
2. Type a short label such as:
   - Regular: `orb10`, `tet10`, `cry10`
   - Dark: `dorb10`, `dtet10`, `dcry10`
3. Press **Enter** to save. Repeat for each artifact type/level you trade, then click **Done**.

You can check what's saved at any time:
```powershell
.\.venv\Scripts\python.exe hs_arts.py list-templates --profile steam
```

## Step 2A: Scan a folder of screenshots (Steam or mobile)

```powershell
.\.venv\Scripts\python.exe hs_arts.py scan path\to\screenshots\ --profile mobile --want "RS10 Tet (1:1)" -v
```

- Automatically copies the formatted Discord message to your clipboard.
- Add `--debug-dir debug_out` to save annotated screenshots with bounding boxes + match scores so you can visually verify every count in seconds.
- Add `--roi 0,0.5,1,0.5` (example: bottom half of screen) to restrict scanning to just the planet cargo panel.

## Step 2B: Live Steam capture mode

Click through your planets in Hades' Star on Steam without saving screenshots manually:

```powershell
.\.venv\Scripts\python.exe hs_arts.py capture --profile steam --want "RS10 Tet (1:1)"
```

- Click a planet -> press **Enter** in the terminal to snap & count it.
- Type `u` + Enter to undo the last planet if you double-snapped.
- Type `d` + Enter when finished -> prints and copies the combined Discord trade post to your clipboard.

## Tuning tips

- **Too few matches?** Lower `--threshold` slightly (e.g. `--threshold 0.76`) or add `--scales 0.95,1.0,1.05`.
- **False positives?** Raise `--threshold` (e.g. `--threshold 0.86`) or pass `--roi` for the planet panel area.
- **Different aspect ratios / devices?** Keep `--profile steam` and `--profile mobile` separate so templates match at native 1:1 pixel scale.
