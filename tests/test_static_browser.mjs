/**
 * End-to-end headless Chrome test for the static GitHub Pages app (docs/).
 * Usage: node tests/test_static_browser.mjs [base_url]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkDedupe } from "./test_dedupe.mjs";

const BASE_URL = process.argv[2] || "http://localhost:8080/";
const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
// Skipped here when missing, but run_scanner_tests.mjs requires them.
const OPTIONAL_SAMPLES = [
  "23305_arrakis.png",
  "23304_arrakis_1.png",
  "23303_gauss_1.png",
  "23309_storage_station.png",
  "23311_storage_scrolled.png",
];
const missingSamples = new Set(OPTIONAL_SAMPLES.filter(
  (name) => !fs.existsSync(path.join(PROJECT_ROOT, "samples", name))
));
const SAMPLES = [
  ...OPTIONAL_SAMPLES.filter((name) => !missingSamples.has(name))
    .map((name) => path.join(PROJECT_ROOT, "samples", name)),
  path.join(PROJECT_ROOT, "tests", "fixtures", "stacked-shipments.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "shipments-panel.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "desktop-shipments.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "desktop-storage.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "desktop-storage-second-view.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "desktop-storage-third-view.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "desktop-storage-social-panel.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "desktop-storage-scrolled-qs.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "timed-artifact-cards.png"),
  path.join(PROJECT_ROOT, "tests", "fixtures", "artifact-container.png"),
];

const CHROME_PATHS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];
const chromeExe = CHROME_PATHS.find((p) => fs.existsSync(p));
if (!chromeExe) {
  console.error("No Chrome/Edge binary found.");
  process.exit(1);
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hs-cdp-"));

const chrome = spawn(
  chromeExe,
  [
    "--headless=new",
    "--disable-gpu",
    "--remote-debugging-port=0", // Chrome picks a free port, so simultaneous runs stay separate
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    BASE_URL,
  ],
  { stdio: "ignore" }
);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForPageTarget() {
  for (let i = 0; i < 120; i++) {
    try {
      // Chrome writes the port it picked to the first line of this file in its own profile
      const [port] = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split("\n");
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await resp.json();
      const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error("Timed out waiting for Chrome DevTools target");
}

/**
 * Scan an image directly and return the raw result. `edit` is the body of a function (context, canvas)
 * that changes the picture first, and `crop` is the [x, y, width, height] to keep.
 */
async function scanImage(evalJs, file, { edit = "", crop = null, scale = 1 } = {}) {
  const png = fs.readFileSync(file).toString("base64");
  return evalJs(`
    (async () => {
      const src = document.querySelector('script[type="module"]').textContent.match(/scanner\\.js\\?v=\\d+/)[0];
      const { loadQsTemplates, scanScreenshotFile } = await import("./" + src);
      const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64,${png}")).blob());
      const full = document.createElement("canvas");
      full.width = bitmap.width;
      full.height = bitmap.height;
      const context = full.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      ((context, canvas) => { ${edit} })(context, full);
      const [x, y, w, h] = ${JSON.stringify(crop)} || [0, 0, full.width, full.height];
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(w * ${scale});
      canvas.height = Math.round(h * ${scale});
      canvas.getContext("2d").drawImage(full, x, y, w, h, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      return scanScreenshotFile(new File([blob], "test.png", { type: "image/png" }), await loadQsTemplates("qs_icons"), {
        includeDebug: false,
      });
    })()
  `);
}

async function checkHeadersAndUncertainty(evalJs) {
  const failures = [];
  const expect = (label, actual, expected) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      failures.push(`${label}:\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
    }
  };
  const fixture = (name) => path.join(PROJECT_ROOT, "tests", "fixtures", name);
  const sample = (name) => path.join(PROJECT_ROOT, "samples", name);
  const header = (r) => [r.planet, r.locationRead, r.locationKey, r.total && `${r.total.used}/${r.total.capacity} ${r.total.unit}`];
  const cards = (r, ...fields) => r.artifacts.map((a) => fields.map((field) => a[field]));
  const uncertain = (r) => r.artifacts.map((a) => a.uncertain.join("+"));

  // Name, location flag and key, and total for every image, as seen in the picture.
  const noTitle = ["Artifact cards (title not visible)", false, null, null];
  const noPlanet = ["Shipments (planet name not read)", false, null, null];
  const storage = (total) => ["Artifact Storage Station", true, "storage-station", total];
  const planet = (name, total) => [name, true, `planet:${name.toLowerCase()}`, total];
  const images = {
    [sample("23303_gauss_1.png")]: [planet("1f - Gauss I", "88/130 tons"), ["", "", ""]],
    [sample("23304_arrakis_1.png")]: [planet("1a - Arrakis I", "88/130 tons"), ["", "", ""]],
    [sample("23305_arrakis.png")]: [planet("1a - Arrakis", "112/130 tons"), ["", "", "", "", "", ""]],
    [sample("23306_research_station.png")]: [["Research Station", true, "research-station", null], []],
    [sample("23309_storage_station.png")]: [storage("4/8 count"), ["", "", "", ""]],
    // The bottom row is cut off below its hexagons, so its levels come from the orb ring.
    [sample("23311_storage_scrolled.png")]: [storage("6/8 count"), ["", "", "", "", "level", "level"]],
    [fixture("stacked-shipments.png")]: [noPlanet, ["", ""]],
    [fixture("shipments-panel.png")]: [planet("1a - Arrakis", "80/130 tons"), ["", ""]],
    [fixture("desktop-shipments.png")]: [planet("1a - Arrakis", "80/130 tons"), ["", ""]],
    [fixture("timed-artifact-cards.png")]: [noTitle, ["level", "level", "level"]],
    [fixture("artifact-container.png")]: [["Artifact Container", true, "container", null], Array(8).fill("")],
  };
  for (const name of ["desktop-storage.png", "desktop-storage-second-view.png", "desktop-storage-third-view.png"]) {
    images[fixture(name)] = [storage("8/8 count"), ["", "", "", "", "level", "level", "level", "level"]];
  }
  // The last card of these two is in the Carried Artifacts section, which the total leaves out. Its level
  // square is too small to read. So are two of the squares in the scrolled view, but nothing is cut off.
  images[fixture("desktop-storage-social-panel.png")] = [
    storage("8/8 count"), ["", "", "", "", "level", "level", "level", "level", "level"],
    { clipped: [4, 5, 6, 7], carried: [8] },
  ];
  images[fixture("desktop-storage-scrolled-qs.png")] = [
    storage("8/8 count"), ["level", "", "", "level", "level"], { clipped: [], carried: [4] },
  ];
  const indexesOf = (r, field) => r.artifacts.flatMap((a, i) => (a[field] ? [i] : []));
  for (const [file, [expectedHeader, expectedUncertain, sections = {}]] of Object.entries(images)) {
    if (!fs.existsSync(file)) continue;
    const name = path.basename(file);
    const result = await scanImage(evalJs, file);
    console.log(`HEADER ${name}: ${JSON.stringify(header(result))}`);
    expect(`Header of ${name}`, header(result), expectedHeader);
    expect(`Uncertain fields of ${name}`, uncertain(result), expectedUncertain);
    const partlyHidden = expectedUncertain.flatMap((fields, i) => (fields && result.locationRead ? [i] : []));
    expect(`Clipped cards of ${name}`, indexesOf(result, "clipped"), sections.clipped || partlyHidden);
    expect(`Carried cards of ${name}`, indexesOf(result, "carried"), sections.carried || []);
    expect(`Hidden cards of ${name}`, result.hiddenCards.length, 0);
  }

  // Grid and list positions.
  const grid = [0, 1].flatMap((row) => [0, 1, 2, 3].map((col) => [row, col]));
  expect("Card positions", cards(await scanImage(evalJs, fixture("artifact-container.png")), "row", "col"), grid);
  if (fs.existsSync(sample("23305_arrakis.png"))) {
    // Hide the second shipment's text. The rows after it keep their place in the list.
    const missed = await scanImage(evalJs, sample("23305_arrakis.png"), {
      edit: 'context.fillStyle = "#1b1f22"; context.fillRect(140, 670, 220, 85);',
    });
    expect("Shipment rows around a missed one", cards(missed, "row", "level", "tons"),
      [[0, 9, 8], [2, 9, 8], [3, 10, 20], [4, 10, 20], [5, 11, 40]]);
  }

  // A trailing I, II or III makes a different planet. Shift the name left and draw the strokes.
  for (const [numeral, shift] of [["I", 7], ["II", 11], ["III", 14]]) {
    const result = await scanImage(evalJs, fixture("shipments-panel.png"), {
      edit: `
        const name = context.getImageData(245, 78, 120, 30);
        const [r, g, b] = context.getImageData(240, 90, 1, 1).data;
        context.fillStyle = "rgb(" + [r, g, b] + ")";
        context.fillRect(225, 78, 160, 30);
        context.putImageData(name, 245 - ${shift}, 78);
        context.fillStyle = "#5b8597";
        for (let i = 0; i < ${numeral.length}; i++) context.fillRect(366 - ${shift} + i * 6, 84, 2, 17);
      `,
    });
    expect(`Planet with numeral ${numeral}`, header(result), planet(`1a - Arrakis ${numeral}`, "80/130 tons"));
  }

  // Unreadable headers give null, not a guess. What is left of a partly covered name could be a name too.
  const fillPanel = (x, y, w, h) => `context.fillStyle = "#21323a"; context.fillRect(${[x, y, w, h]});`;
  const nameHidden = await scanImage(evalJs, fixture("shipments-panel.png"), { edit: fillPanel(225, 78, 160, 30) });
  expect("Covered planet name", header(nameHidden), ["Shipments (planet name not read)", false, null, "80/130 tons"]);
  const totalHidden = await scanImage(evalJs, fixture("shipments-panel.png"), { edit: fillPanel(393, 103, 20, 20) });
  expect("Partly covered tonnage", header(totalHidden), planet("1a - Arrakis", null));
  const barMismatch = await scanImage(evalJs, fixture("shipments-panel.png"), {
    edit: 'context.drawImage(canvas, 230, 110, 20, 6, 310, 110, 60, 6);',
  });
  expect("Tonnage that contradicts its bar", header(barMismatch), planet("1a - Arrakis", null));

  // Without its title a panel of cards is not known to be the Storage Station.
  const container = fixture("artifact-container.png");
  const allLevel11 = Array(8).fill([11, 358]);
  for (const top of [90, 170]) {
    const result = await scanImage(evalJs, container, { crop: [0, top, 613, 768 - top] });
    expect(`Container without its title, cropped at ${top}`, header(result), noTitle);
    expect(`Cards of the container cropped at ${top}`, cards(result, "level", "boost_pct"), allLevel11);
  }
  const popupOnly = await scanImage(evalJs, fixture("desktop-storage.png"), { edit: fillPanel(145, 250, 245, 35) });
  expect("PC popup is not the panel title", header(popupOnly).slice(0, 3), noTitle.slice(0, 3));

  // Cover the second row at different heights, the way the game's own controls do.
  const desktopTypes = ["Combat", "Combat", "Weapon", "Weapon", "Combat", "Weapon", "Combat", "Miner"];
  const covers = {
    game: (y) => `context.drawImage(canvas, 104, 555, 330, 100, 104, ${y}, 330, 100);`,
    plain: (y) => `context.fillStyle = "#c6b0ff"; context.fillRect(104, ${y}, 330, 200);`,
  };
  for (const [kind, cover] of Object.entries(covers)) {
    for (const scale of [1, 0.9]) {
      for (const y of [490, 512]) {
        const result = await scanImage(evalJs, fixture("desktop-storage.png"), { edit: cover(y), scale });
        const label = `Desktop row two with only its pills visible (${kind} cover at ${y}, x${scale})`;
        expect(label, cards(result, "type", "level", "row"), desktopTypes.slice(0, 4).map((type) => [type, 11, 0]));
        expect(`${label}, hidden cards`, result.hiddenCards.map((c) => [c.row, c.col]), grid.slice(4));
      }
      const result = await scanImage(evalJs, fixture("desktop-storage.png"), { edit: cover(536), scale });
      const label = `Desktop row two cut through its hexagons (${kind} cover, x${scale})`;
      expect(label, cards(result, "type", "level", "boost_pct", "row", "clipped"),
        desktopTypes.map((type, i) => [type, i < 4 ? 11 : 0, 358, i < 4 ? 0 : 1, i >= 4]));
      // At 0.9 scale the level squares are 10 pixels wide, so the first row may also rely on its rings.
      expect(`${label}, uncertain fields`, uncertain(result).slice(scale < 1 ? 4 : 0),
        [...(scale < 1 ? [] : ["", "", "", ""]), "level", "level", "level", "level"]);
      expect(`${label}, header`, header(result), storage("8/8 count"));
    }
  }

  // Levels 9 and 10 with the squares covered come from the rings, and a cut ring gives no level.
  const phoneStorage = sample("23309_storage_station.png");
  for (const [y, scale, levels] of [[776, 1, [10, 9, 9, 10]], [776, 0.75, [10, 9, 9, 10]], [776, 1.5, [10, 9, 9, 10]],
    [790, 1, [10, 9, 9, 10]], [740, 1, [0, 0, 0, 0]], [740, 1.5, [0, 0, 0, 0]]]) {
    const result = await scanImage(evalJs, phoneStorage, {
      edit: `context.fillStyle = "#c6b0ff"; context.fillRect(0, ${y}, canvas.width, canvas.height);`, scale,
    });
    const label = `Storage row covered from ${y} (x${scale})`;
    expect(label, cards(result, "type", "level"), ["Shield", "Drone", "Combat", "Combat"].map((type, i) => [type, levels[i]]));
    expect(`${label}, uncertain fields`, uncertain(result), Array(4).fill("level"));
  }

  // Levels of whole rows at other screen sizes.
  for (const scale of [0.75, 0.9, 1.25, 1.5]) {
    const result = await scanImage(evalJs, phoneStorage, { scale });
    expect(`Storage levels at x${scale}`, cards(result, "level"), [[10], [9], [9], [10]]);
    expect(`Uncertain storage fields at x${scale}`, uncertain(result), ["", "", "", ""]);
  }
  for (const scale of [0.85, 0.9, 1.25]) {
    const result = await scanImage(evalJs, fixture("desktop-storage.png"), { scale });
    expect(`Desktop storage levels at x${scale}`, cards(result, "level"), Array(8).fill([11]));
  }

  // Timer cards cut above the bottom of their ring.
  const timedCut = await scanImage(evalJs, fixture("timed-artifact-cards.png"), { crop: [0, 0, 421, 125] });
  expect("Timer cards cut through their hexagons", cards(timedCut, "type", "level"), [["Drone", 0], ["Shield", 0], ["Shield", 0]]);

  // A row scrolled halfway under the panel header, and a shipment behind the panel footer.
  const topCut = await scanImage(evalJs, container, { edit: fillPanel(30, 160, 550, 40) });
  expect("Cards with cut boost pills", cards(topCut, "level", "boost_pct"),
    Array.from({ length: 8 }, (_, i) => [11, i < 4 ? 0 : 358]));
  expect("Uncertain fields of cards with cut boost pills", uncertain(topCut), Array.from({ length: 8 }, (_, i) => (i < 4 ? "boost" : "")));
  const footer = await scanImage(evalJs, fixture("shipments-panel.png"), { edit: fillPanel(20, 372, 570, 60) });
  expect("Shipment with a cut boost pill", cards(footer, "type", "level", "boost_pct", "clipped"),
    [["Transport", 11, 358, false], ["Transport", 11, 0, true]]);

  if (failures.length) throw new Error("Header and uncertainty assertions failed:\n" + failures.join("\n"));
}

/** An edit that paints a planet name over the one in a phone Shipments screenshot. */
const paintName = (name) => `
  context.drawImage(canvas, 180, 310, 504, 14, 180, 324, 504, 48); // panel background over the old name
  context.fillStyle = "rgb(98, 143, 163)";
  context.font = "30px Arial";
  context.textAlign = "center";
  context.fillText(${JSON.stringify(name)}, 432, 359);
`;

/** Players can give a planet any name. The label shows it, and the key decides what may be merged. */
async function checkPlanetNames(evalJs) {
  const file = path.join(PROJECT_ROOT, "samples", "23304_arrakis_1.png");
  if (!fs.existsSync(file)) return;
  const unread = "Shipments (planet name not read)";
  const failures = [];
  // OCR is unsure of these, so they may go without a key. That only means their screenshots are not merged.
  const mayLackKey = new Set(["Arrakis III", "gypsy", "Artifact Container", "\u0410\u0440\u0440\u0430\u043a\u0438\u0441"]);
  for (const [name, key = `planet:${name.toLowerCase()}`, label = name] of [
    ["Homeworld"], ["luna"], ["Base 42"], ["X-17/b"], ["The Great Hydrogen Farm"], ["42"], ["1"], ["Terra"],
    ["Kepler-186f"], ["Bob's Mill"], ["rarity Type AVA"], ["Vega II"], ["gypsy"], ["Hey !"],
    // Named after another screen.
    ["Storage Station"], ["Artifact Container"], ["Research Station"],
    // One character, space or dot more makes another planet.
    ["Arrakis"], ["Arrakis I"], ["Arrakis II"], ["Arrakis III"], ["Arrakis 1"], ["Arrakis 11"], ["Arrakis 111"],
    ["Arrakis 1 1"], ["Arrakis1"], ["Arrakis."],
    ["Ali"], ["All"],
    ["Illinois", null], // I and l look the same, and OCR is not confident enough here
    // Names that cannot be told from another one: a lost accent, a cut end and scripts OCR does not know.
    // Cyrillic can read as the Latin letters it looks like.
    ["\u00c9lan", null, "Elan"], ["Ve\u0121a", null, null], ["Ve\u011fa", null, null], ["Da\u011f", null, null],
    ["Long name...", null], ["The Extremely Long Planet Name Of Doom", null, unread],
    ["\u0410\u0440\u0440\u0430\u043a\u0438\u0441", "planet:appakuc", null], ["\u4e2d\u56fd\u661f\u7403", null, unread], ["", null, unread],
  ]) {
    const result = await scanImage(evalJs, file, { edit: paintName(name) });
    console.log(`PLANET ${JSON.stringify(name)} -> ${JSON.stringify(result.planet)} -> ${JSON.stringify(result.locationKey)}`);
    // A null label is one that is known to be wrong but harmless.
    const isKeyRight = result.locationKey === key || (result.locationKey === null && mayLackKey.has(name));
    if (!isKeyRight || (label !== null && result.planet !== label) ||
        result.artifacts.length !== 3) failures.push(name);
  }
  if (failures.length) throw new Error(`Wrong label or key for planets: ${JSON.stringify(failures)}`);
}

/** What the page shows about the last scan. */
const PAGE_STATE = `
  (() => {
    const byId = (id) => document.getElementById(id);
    return {
      status: byId("status").textContent,
      total: Number(byId("totalCount").textContent),
      kept: byId("keptSummary").textContent,
      post: byId("discordOutput").value,
      isOptionVisible: byId("mergeOption").checkVisibility(),
      isChecked: byId("mergeOverlaps").checked,
      warnings: Array.from(byId("scanWarnings").children, (el) => el.textContent),
      cards: Array.from(document.querySelectorAll(".planet-card"), (card) => ({
        meta: card.querySelector(".planet-meta").textContent,
        rows: card.querySelectorAll("tbody tr").length,
        alsoIn: Array.from(card.querySelectorAll("tr.merged-row .also-in"), (td) => td.textContent),
      })),
    };
  })()
`;

const sumOf = (cards, count) => cards.reduce((sum, card) => sum + count(card), 0);

function assertEqual(label, actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}:\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  }
}

/** Switch merging off and on again with all samples and fixtures scanned together. */
async function checkMergedSamples(evalJs) {
  // Reading the page in the same task as the click shows that nothing is scanned again.
  const toggle = `document.getElementById("mergeOverlaps").click()`;
  const on = await evalJs(PAGE_STATE);
  await evalJs(`document.querySelectorAll(".debug-details")[1].open = true`);
  const off = await evalJs(`${toggle}; ${PAGE_STATE}`);
  const isDetailsOpen = await evalJs(`document.querySelectorAll(".debug-details")[1].open`);
  const again = await evalJs(`${toggle}; ${PAGE_STATE}`);
  await evalJs(`document.querySelectorAll(".debug-details")[1].open = false`);
  console.log(`MERGED COUNTS: ${on.total} with merging, ${off.total} without`);
  console.log("MERGE WARNINGS:", JSON.stringify(on.warnings));

  const rows = sumOf(on.cards, (card) => card.rows);
  const merged = sumOf(on.cards, (card) => card.alsoIn.length);
  assertEqual("Merge option on", [on.isOptionVisible, on.isChecked], [true, true]);
  assertEqual("Merge option off", [off.isOptionVisible, off.isChecked], [true, false]);
  // The fixtures alone show 2 + 2 Shipments, 8 + 9 stored, 1 carried, 3 + 8 other cards.
  const expectedOn = missingSamples.size === 0 ? 51 : missingSamples.size === OPTIONAL_SAMPLES.length ? 33 : on.total;
  assertEqual("Artifacts with merging", [on.total, rows - merged], [expectedOn, expectedOn]);
  assertEqual("Artifacts without merging", [off.total, sumOf(off.cards, (card) => card.alsoIn.length)], [rows, 0]);
  const done = (state) => `Done \u2014 found ${state.total} artifact(s) across ${SAMPLES.length} screenshot(s).`;
  assertEqual("Status with merging", on.status, `${done(on)} Merged ${merged} repeat(s).`);
  assertEqual("Status without merging", off.status, done(off));
  for (const state of [on, off]) {
    if (!state.post.includes(`WTS Artifacts (${state.total})`)) throw new Error("Wrong total in the post:\n" + state.post);
  }
  assertEqual("Warnings without merging", off.warnings, []);
  if (!isDetailsOpen) throw new Error("Switching merging closed an open verification screenshot");
  assertEqual("Page after switching merging off and on", again, on);

  // Picks hold back the same artifacts either way, counted once or in every screenshot.
  await evalJs(`document.querySelector('.pick[data-key="Transport"]').click()`);
  const pickedOn = await evalJs(PAGE_STATE);
  const pickedOff = await evalJs(`${toggle}; ${PAGE_STATE}`);
  await evalJs(`${toggle}; document.getElementById("clearPicksBtn").click()`);
  for (const [picked, all, held] of [[pickedOn, on, 4], [pickedOff, off, 6]]) {
    assertEqual("Transports looked for", [picked.total, picked.kept, picked.status],
      [all.total - held, `Keeping ${held} artifacts you are looking for out of this post.`, all.status]);
    if (!picked.post.includes(`WTS Artifacts (${picked.total})`) || !picked.post.endsWith("**WTB**\n• 🟡 **Transport**")) {
      throw new Error("Wrong post with a pick:\n" + picked.post);
    }
  }
  assertEqual("Page after clearing the pick", await evalJs(PAGE_STATE), on);
}

/** Upload edited pictures through the page, scan them and return what it shows. */
async function scanInPage(evalJs, shots) {
  const files = shots.map(({ name, file, edit = null }) => ({
    name, edit, png: fs.readFileSync(file).toString("base64"),
  }));
  await evalJs(`
    (async () => {
      document.getElementById("clearBtn").click();
      const upload = new DataTransfer();
      for (const { name, edit, png } of ${JSON.stringify(files)}) {
        let blob = await (await fetch("data:image/png;base64," + png)).blob();
        if (edit) {
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement("canvas");
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const context = canvas.getContext("2d");
          context.drawImage(bitmap, 0, 0);
          new Function("context", "canvas", edit)(context, canvas);
          blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        }
        upload.items.add(new File([blob], name, { type: "image/png" }));
      }
      const fileInput = document.getElementById("fileInput");
      fileInput.files = upload.files;
      fileInput.dispatchEvent(new Event("change"));
      document.getElementById("scanBtn").click();
    })()
  `);
  for (let i = 0; i < 160; i++) {
    const state = await evalJs(PAGE_STATE);
    if (state.status.startsWith("Done")) return state;
    if (state.status.startsWith("Scan failed")) break;
    await sleep(250);
  }
  throw new Error("Scan did not finish: " + (await evalJs(PAGE_STATE)).status);
}

/** An edit that draws the scrollbar of a phone Shipments list, or none when `offset` is null. */
const paintShipmentsBar = (offset, rowCount) => {
  const [top, bottom, pitch, padding] = [479, 1344, 140, 8];
  const view = bottom - top;
  const list = rowCount * pitch + padding;
  return `
    context.drawImage(canvas, 836, 586, 9, 760, 825, 586, 9, 760);
    ${offset === null ? "" : `
      context.fillStyle = "rgb(160, 229, 255)";
      context.beginPath();
      context.roundRect(827, ${top + (offset / list) * view}, 7, ${(view * view) / list}, 3.5);
      context.fill();
    `}
  `;
};

/** What the scrollbar says about the place of the first artifact, and how long the list is. */
async function checkScrollbars(evalJs) {
  const failures = [];
  const expect = async (label, file, options, expected) => {
    const { scroll } = await scanImage(evalJs, file, options);
    const actual = scroll && [scroll.firstRow, scroll.rowCount];
    console.log(`SCROLL ${label}: ${JSON.stringify(actual)}`);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  };
  const fixture = (name) => path.join(PROJECT_ROOT, "tests", "fixtures", name);
  const sample = (name) => path.join(PROJECT_ROOT, "samples", name);
  const files = {
    [fixture("storage-scrolled-top.png")]: [0, 3],
    [fixture("storage-scrolled-middle.png")]: [1, 3],
    [fixture("storage-scrolled-bottom.png")]: [2, 3],
    [fixture("desktop-storage.png")]: [0, 2],
    [fixture("desktop-storage-second-view.png")]: [0, 2],
    [fixture("desktop-storage-third-view.png")]: [0, 2],
    [fixture("desktop-storage-social-panel.png")]: [0, 2],
    [fixture("desktop-storage-scrolled-qs.png")]: [1, 2],
    [fixture("artifact-container.png")]: null,
    [fixture("desktop-shipments.png")]: null,
    [fixture("shipments-panel.png")]: null,
    [fixture("shipments-selected.png")]: null,
    [sample("23303_gauss_1.png")]: null,
    [sample("23304_arrakis_1.png")]: null,
    [sample("23305_arrakis.png")]: [1, 7],
    [sample("23306_research_station.png")]: null,
    [sample("23309_storage_station.png")]: [0, 2],
    [sample("23311_storage_scrolled.png")]: [0, 2],
  };
  for (const [file, expected] of Object.entries(files)) {
    if (fs.existsSync(file)) await expect(path.basename(file), file, {}, expected);
  }
  for (const scale of [0.75, 1.25]) {
    await expect(`Phone storage at x${scale}`, fixture("storage-scrolled-middle.png"), { scale }, [1, 3]);
  }
  // A thumb that contradicts the cards, or that is not whole, gives no place.
  const middle = fixture("storage-scrolled-middle.png");
  const hide = (y, h) => ({ edit: `context.fillStyle = "#2b373d"; context.fillRect(802, ${y}, 9, ${h});` });
  await expect("Thumb cut short", middle, hide(960, 60), null);
  await expect("Thumb in two parts", middle, hide(850, 10), null);
  await expect("Thumb half a row off", middle, { edit: "context.drawImage(canvas, 802, 690, 9, 330, 802, 600, 9, 330); context.fillStyle = '#2b373d'; context.fillRect(802, 927, 9, 95);" }, null);
  if (failures.length) throw new Error("Wrong scrollbar readings:\n" + failures.join("\n"));
}

/** Three views of a storage of ten Shields and Weapons. The last one hides the pills of the second row. */
async function checkScrolledStorage(evalJs) {
  const [top, middle, bottom] = ["top", "middle", "bottom"].map((name) =>
    ({ name: `${name}.png`, file: path.join(PROJECT_ROOT, "tests", "fixtures", `storage-scrolled-${name}.png`) }));
  for (const [shots, total, all, warning] of [
    // The last row of the middle view is cut off too high to show its level.
    [[top, bottom], 10, 10], [[bottom, top], 10, 10],
    [[top, middle], 10, 14, /middle\.png: The level of 2 artifact\(s\) could not be read/],
    [[middle, top], 10, 14, /middle\.png: The level of 2 artifact\(s\) could not be read/],
    [[top, middle, bottom], 10, 16], [[bottom, middle, top], 10, 16], [[middle, bottom, top], 10, 16],
    [[middle, bottom], 6, 8, /4 artifacts may be missing.*in row 1 of the list/],
  ]) {
    const label = `Storage views ${shots.map(({ name }) => name).join(" + ")}`;
    const state = await scanInPage(evalJs, shots);
    console.log(`${label}: ${state.total}, ${JSON.stringify(state.warnings)}`);
    const off = await evalJs(`document.getElementById("mergeOverlaps").click(); ${PAGE_STATE}`);
    assertEqual(label, [state.total, off.total, state.warnings.length], [total, all, warning ? 1 : 0]);
    if (warning && !warning.test(state.warnings[0])) throw new Error(`${label}: wrong warning ${state.warnings[0]}`);
  }
}

async function checkMergeOption(evalJs, send) {
  const fixture = (name) => path.join(PROJECT_ROOT, "tests", "fixtures", name);
  await evalJs(`
    document.getElementById("planetResults").closest("details").open = true;
    document.getElementById("clearPicksBtn").click();
  `);

  // A container of three rows, seen as rows 1-2 and rows 2-3. The second view moves row 2 to the top
  // and puts the first row, with its first card replaced by a Miner, below it.
  const container = fixture("artifact-container.png");
  const scrolled = [
    { name: "top.png", file: container },
    {
      name: "bottom.png",
      file: container,
      edit: `
        const [first, second] = [185, 442].map((y) => context.getImageData(30, y, 550, 235));
        context.putImageData(second, 30, 185);
        context.putImageData(first, 30, 442);
        context.drawImage(canvas, 455, 442, 124, 235, 37, 442, 124, 235);
      `,
    },
  ];
  for (const shots of [scrolled, [...scrolled].reverse()]) {
    const state = await scanInPage(evalJs, shots);
    assertEqual("Scrolled container", [state.total, sumOf(state.cards, (card) => card.alsoIn.length)], [12, 4]);
    if (state.warnings.length !== 1 || !/Artifact Container: .*no total confirms/.test(state.warnings[0])) {
      throw new Error("Expected one warning about the container: " + JSON.stringify(state.warnings));
    }
  }

  // On a phone the notes stay inside their card.
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
  const narrow = await evalJs(`
    ({
      page: document.documentElement.scrollWidth,
      outside: Array.from(document.querySelectorAll(".planet-card td, .planet-card th"))
        .filter((el) => el.getBoundingClientRect().right > el.closest(".planet-card").getBoundingClientRect().right).length,
      notes: Array.from(document.querySelectorAll(".merged-row .also-in")).filter((el) => el.checkVisibility()).length,
    })
  `);
  await send("Emulation.clearDeviceMetricsOverride");
  assertEqual("Merged rows on a phone", narrow, { page: 360, outside: 0, notes: 4 });

  // The checkbox works with its label and the Space key.
  const label = await evalJs(`document.getElementById("mergeOverlaps").labels[0].textContent.trim()`);
  assertEqual("Merge option label", label, "Merge overlapping screenshots");
  await evalJs(`document.getElementById("mergeOverlaps").focus()`);
  const space = { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
  await send("Input.dispatchKeyEvent", { type: "keyDown", text: " ", ...space });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...space });
  const off = await evalJs(PAGE_STATE);
  assertEqual("Scrolled container after pressing Space", [off.isChecked, off.total, off.warnings], [false, 16, []]);

  // Clear switches merging on again and leaves nothing behind.
  await evalJs(`document.getElementById("clearBtn").click()`);
  const cleared = await evalJs(PAGE_STATE);
  assertEqual("Merge option after Clear",
    [cleared.isChecked, cleared.isOptionVisible, cleared.warnings, cleared.cards], [true, false, [], []]);

  // The same file twice is a repeat even though its planet name is not visible.
  const stacked = fixture("stacked-shipments.png");
  const twice = await scanInPage(evalJs, [{ name: "a.png", file: stacked }, { name: "b.png", file: stacked }]);
  assertEqual("Same file twice", [twice.total, twice.cards.map((card) => card.alsoIn), twice.warnings],
    [2, [[], ["also in a.png", "also in a.png"]], []]);

  // A stored Combat was replaced between these two views, so 9 different artifacts pass through a storage
  // of 8. The upper row of the second view shows no pills and is not read. Both views show one carried card.
  const changed = await scanInPage(evalJs, ["social-panel", "scrolled-qs"].map((name) =>
    ({ name: `${name}.png`, file: fixture(`desktop-storage-${name}.png`) })));
  assertEqual("Storage that changed", [changed.total, sumOf(changed.cards, (card) => card.rows)], [10, 14]);
  if (changed.warnings.length !== 2 || !/Station: the contents seem to have changed/.test(changed.warnings[0]) ||
      !/\(carried\): .*no total confirms/.test(changed.warnings[1])) {
    throw new Error("Wrong warnings for the changed storage: " + JSON.stringify(changed.warnings));
  }

  // Nothing to merge, so no checkbox.
  const single = await scanInPage(evalJs, [{ name: "a.png", file: container }]);
  assertEqual("One screenshot", [single.total, single.isOptionVisible, single.warnings], [8, false, []]);

  // Six shipments seen as rows 1-4 and rows 2-6. A seventh, of 8 tons, is scrolled out of both views.
  const arrakis = path.join(PROJECT_ROOT, "samples", "23305_arrakis.png");
  if (fs.existsSync(arrakis)) {
    const cover = (y) => `context.fillStyle = "#1b1f22"; context.fillRect(31, ${y}, 790, ${1351 - y});`;
    const edits = [
      cover(1070),
      `context.drawImage(canvas, 31, 650, 790, 700, 31, 510, 790, 700); ${cover(1210)}`,
    ];
    const withBars = (bars, views = edits) => views.map((edit, i) => ({ name: ["top.png", "bottom.png"][i], file: arrakis, edit: edit + bars[i] }));
    const shots = withBars([0, 1].map(() => paintShipmentsBar(null)));
    for (const order of [shots, [...shots].reverse()]) {
      const state = await scanInPage(evalJs, order);
      assertEqual("Scrolled Shipments", [state.total, sumOf(state.cards, (card) => card.rows)], [6, 9]);
      if (state.warnings.length !== 1 || !/Arrakis: 8 tons may be missing/.test(state.warnings[0])) {
        throw new Error("Expected one warning about missing tons: " + JSON.stringify(state.warnings));
      }
    }

    // The same views with scrollbars. The first and the last of eight rows are in neither of them.
    // Then with bars that put both views at the same place, which their artifacts contradict.
    // Only the rows move, because the game keeps the panel and what shines through it in place.
    const rowsOnly = edits.map((edit) => edit.replaceAll("31, ", "50, ").replaceAll("790, ", "760, "));
    for (const [offsets, expected, warnings] of [
      [[123, 263], [6, 9], [/Arrakis: 8 tons may be missing.*in rows 1, 8 of the list/]],
      [[123, 123], [6, 9], [/scrollbars and the artifacts do not agree/, /8 tons may be missing/]],
    ]) {
      const state = await scanInPage(evalJs, withBars(offsets.map((offset) => paintShipmentsBar(offset, 8)), rowsOnly));
      assertEqual(`Shipments scrolled to ${offsets}`, [state.total, sumOf(state.cards, (card) => card.rows)], expected);
      if (state.warnings.length !== warnings.length || !warnings.every((re, i) => re.test(state.warnings[i]))) {
        throw new Error(`Wrong warnings for Shipments scrolled to ${offsets}: ` + JSON.stringify(state.warnings));
      }
    }

    // The same two views of planets with other names. Only equal names are merged.
    const named = (...names) => shots.map((shot, i) => ({ ...shot, edit: shot.edit + paintName(names[i]) }));
    for (const names of [["Arrakis 1", "Arrakis 11"], ["Arrakis I", "Arrakis II"], ["Arrakis", "Arrakis I"]]) {
      const apart = await scanInPage(evalJs, named(...names));
      assertEqual(`Shipments of ${names.join(" and ")}`, [apart.total, apart.isOptionVisible, apart.warnings], [9, false, []]);
    }
    const accented = await scanInPage(evalJs, named("\u00c9lan", "\u00c9lan"));
    assertEqual("Shipments of a name without a key", [accented.total, accented.isOptionVisible], [9, false]);
    if (accented.warnings.length !== 1 || !/may repeat/.test(accented.warnings[0])) {
      throw new Error("Expected a warning about a possible repeat: " + JSON.stringify(accented.warnings));
    }
    const merged = await scanInPage(evalJs, named("Homeworld", "Homeworld"));
    assertEqual("Scrolled Shipments of a plain name", [merged.total, sumOf(merged.cards, (card) => card.rows)], [6, 9]);

    // Switching merging writes a new post, like the other format options do. That is not a hand edit.
    const copies = await evalJs(`
      (async () => {
        const copies = [];
        Object.defineProperty(window, "umami", {
          configurable: true, get: () => ({ track: (event, data) => { copies.push([event, data?.edited]); } }), set() {},
        });
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
        const byId = (id) => document.getElementById(id);
        const copy = async () => {
          byId("copyBtn").click();
          await new Promise((resolve) => setTimeout(resolve, 100));
        };
        byId("mergeOverlaps").click();
        await copy();
        byId("discordOutput").value += " edited";
        await copy();
        byId("mergeOverlaps").click();
        await copy();
        return copies;
      })()
    `);
    assertEqual("Copies around switching merging", copies, [false, true, false].map((edited) => ["discord_post_copied", edited]));
  }
  console.log("MERGE OPTION CHECK OK");
}

async function run() {
  try {
    const dedupeFailures = checkDedupe();
    if (dedupeFailures.length) throw new Error("Dedupe cases failed:\n" + dedupeFailures.join("\n"));
    const target = await waitForPageTarget();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res);
      ws.addEventListener("error", rej);
    });

    let nextId = 1;
    const pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });

    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    const evalJs = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };

    await send("DOM.enable");
    await send("Runtime.enable");

    // Wait for page navigation and QS icons to finish loading
    for (let i = 0; i < 40; i++) {
      const st = await evalJs(`document.getElementById("status")?.textContent || ""`);
      if (st.includes("Ready")) break;
      await sleep(250);
    }

    // Verify PWA manifest, icons, active Service Worker (with timeout), and Share Target POST -> redirect -> load
    const pwaCheck = await evalJs(`
      (async () => {
        const mResp = await fetch("./manifest.webmanifest");
        if (!mResp.ok) throw new Error("manifest HTTP " + mResp.status);
        const manifest = await mResp.json();
        if (!manifest.share_target || !manifest.icons || manifest.icons.length < 2) {
          throw new Error("manifest missing share_target or icons");
        }
        for (const ic of manifest.icons) {
          const r = await fetch(ic.src);
          if (!r.ok) throw new Error("icon HTTP " + r.status + " for " + ic.src);
        }
        const swReady = Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, rej) => setTimeout(() => rej(new Error("SW ready timeout")), 8000)),
        ]);
        const reg = await swReady;
        if (!reg || !reg.active) throw new Error("SW not active");
        // "ready" can resolve before the worker claims this page, and an unclaimed page's POST skips the worker.
        for (let i = 0; i < 80 && !navigator.serviceWorker.controller; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!navigator.serviceWorker.controller) throw new Error("SW did not take control of the page");

        // Test Web Share Target POST -> 303 redirect to ?share_batch=<id>
        const fd = new FormData();
        const tinyPng = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137,0,0,0,13,73,68,65,84,120,156,99,248,15,4,0,9,251,3,253,167,165,244,183,0,0,0,0,73,69,78,68,174,66,96,130]);
        fd.append("screenshots", new File([tinyPng], "shared_test.png", { type: "application/octet-stream" }));
        const shareResp = await fetch("./share-target", { method: "POST", body: fd, redirect: "manual" });
        const redirectLoc = shareResp.headers.get("location") || shareResp.url || "";
        // In SW manual redirect, opaqueredirect has type='opaqueredirect' and status=0; follow it in a second check
        const followed = await fetch("./share-target", { method: "POST", body: fd });
        const finalUrl = new URL(followed.url);
        const batchId = finalUrl.searchParams.get("share_batch");
        if (!batchId) throw new Error("Share target did not redirect with share_batch: " + followed.url);
        // Clean up the test share batch from cache
        const sc = await caches.open("hs-artifacts-shared-v1");
        const keys = await sc.keys();
        const matchedKeys = keys.filter((k) => new URL(k.url).pathname.includes("/shared-item/" + batchId + "/"));
        if (matchedKeys.length !== 1) throw new Error("Expected 1 cached shared item, got " + matchedKeys.length);
        for (const k of keys) await sc.delete(k);

        return {
          name: manifest.short_name,
          shareAction: manifest.share_target.action,
          swActive: true,
          shareBatchVerified: true,
        };
      })()
    `);
    if (!pwaCheck || !pwaCheck.swActive || !pwaCheck.shareBatchVerified) {
      throw new Error("PWA / Share Target check failed: " + JSON.stringify(pwaCheck));
    }
    console.log("PWA + SHARE TARGET CHECK OK:", JSON.stringify(pwaCheck));

    // Record analytics calls, and let copying succeed in headless Chrome. The real tracker loads late and must not replace this.
    const analyticsStub = `
      window.tracked = [];
      Object.defineProperty(window, "umami", {
        configurable: true, get: () => ({ track: (event, data) => { tracked.push([event, data ?? null]); } }), set() {},
      });
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
      undefined;
    `;
    const stubAnalytics = () => evalJs(analyticsStub);
    const takeTracked = () => evalJs("tracked.splice(0)");
    const expectTracked = async (label, expected) => {
      const actual = await takeTracked();
      for (const [, data] of actual) {
        if (data && "duration_s" in data) {
          if (!(data.duration_s > 0)) throw new Error(`Bad duration in ${label}: ${data.duration_s}`);
          delete data.duration_s;
        }
      }
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`Wrong analytics for ${label}: ${JSON.stringify(actual)}`);
      }
    };
    await stubAnalytics();

    // Attach the Android and PC screenshots to #fileInput
    const { root } = await send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
    await send("DOM.setFileInputFiles", { nodeId, files: SAMPLES });

    // Click Scan Artifacts
    await sleep(300);
    await evalJs(`document.getElementById("scanBtn").click()`);

    // Poll until status starts with "Done" or "Scan failed" (max 90s for first WASM/eng download)
    let finalStatus = "";
    for (let i = 0; i < 180; i++) {
      finalStatus = await evalJs(`document.getElementById("status")?.textContent || ""`);
      if (finalStatus.startsWith("Done") || finalStatus.startsWith("Scan failed")) break;
      await sleep(500);
    }

    const discordMsg = await evalJs(`document.getElementById("discordOutput")?.value || ""`);
    const rowsText = await evalJs(`
      Array.from(document.querySelectorAll(".planet-card")).map(c => ({
        title: c.querySelector(".planet-title")?.textContent,
        meta: c.querySelector(".planet-meta")?.textContent,
        rows: Array.from(c.querySelectorAll("tbody tr")).map(tr =>
          Array.from(tr.querySelectorAll("td:not(.also-in)")).map(td => td.textContent.trim())
        )
      }))
    `);

    console.log("STATUS:", finalStatus);
    console.log("\n=== DISCORD MESSAGE ===\n" + discordMsg);
    console.log("\n=== PER-PLANET TABLE ===");
    for (const p of rowsText) {
      console.log(`-- ${p.title} (${p.meta}) --`);
      for (const r of p.rows) console.log("  ", r.join(" | "));
    }

    // Strict assertions so regressions fail with non-zero exit code
    if (!finalStatus.startsWith("Done")) {
      throw new Error(`Expected Done status, got: "${finalStatus}"`);
    }
    await checkMergedSamples(evalJs);
    await evalJs(`
      (() => {
        const format = document.getElementById("style");
        const credit = document.getElementById("includeCredit");
        const customize = format.closest("details");
        const review = document.getElementById("planetResults").closest("details");
        if (!customize || customize.open || !review || review.open ||
            credit.closest("details") !== customize || !review.querySelector(".debug-details img") ||
            document.querySelector("#want, #ign, #note, #includeDebug")) {
          throw new Error("Unexpected scan results layout");
        }
        customize.querySelector("summary").click();
        format.value = "table";
        format.dispatchEvent(new Event("change"));
        if (!customize.open || !document.getElementById("discordOutput").value.includes("QS Tech")) {
          throw new Error("Changing the Discord format did not update the post");
        }
      })()
    `);
    await expectTracked("first scan", [
      ["scan_started", { source: "picker", installed: false }],
      ["scan_outcome", { result: "artifacts_found", screen: "mixed", screenshot_count: SAMPLES.length, unknown_qs: 0 }],
    ]);
    await evalJs(`
      document.getElementById("reportBtn").click();
      document.getElementById("reportBtn").click();
      document.getElementById("copyBtn").click();
    `);
    await sleep(100);
    await expectTracked("report and copy", [
      ["misread_reported", { screen: "mixed" }],
      ["discord_post_copied", {
        method: "button", edited: false, style: "table", tech_emojis: "not_used", tool_link: false, looking_for: false,
      }],
    ]);
    // Real Ctrl+C presses on the post, whole and in part, then the button's fallback after a hand edit
    const pressCopy = async (command = "copy") => {
      const letter = command === "cut" ? "x" : "c";
      const key = { key: letter, code: `Key${letter.toUpperCase()}`, windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0), modifiers: 2 };
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", commands: [command], ...key });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      await sleep(100);
    };
    const expectCopy = async (method, edited) => {
      const events = (await takeTracked()).map(([event, data]) => [event, data.method, data.edited]);
      if (JSON.stringify(events) !== JSON.stringify([["discord_post_copied", method, edited]])) {
        throw new Error(`Expected one ${method} copy, got ${JSON.stringify(events)}`);
      }
    };
    await evalJs('discordOutput.focus(); discordOutput.select()');
    await pressCopy();
    await expectCopy("manual", false);
    await evalJs("discordOutput.setSelectionRange(0, 5)");
    await pressCopy();
    await expectCopy("manual_part", false);
    await pressCopy("cut");
    await expectTracked("cutting part of the post", []);
    await evalJs('style.dispatchEvent(new Event("change")); discordOutput.select()');
    await pressCopy("cut");
    await expectCopy("cut", false);
    if (await evalJs("discordOutput.value")) throw new Error("Cutting the post did not empty the box");
    await evalJs('style.dispatchEvent(new Event("change"))');

    // Drag events are simulated, because headless Chrome has no other window to drop on
    const dragPost = (end, dropEffect, dropInside) => evalJs(`
      (() => {
        discordOutput.setSelectionRange(0, ${end});
        const fire = (type, dropEffect) => {
          const dataTransfer = new DataTransfer();
          if (dropEffect) Object.defineProperty(dataTransfer, "dropEffect", { value: dropEffect }); // read-only here
          discordOutput.dispatchEvent(new DragEvent(type, { bubbles: true, dataTransfer }));
        };
        fire("dragstart");
        if (${dropInside}) fire("drop");
        fire("dragend", "${dropEffect}");
      })()
    `);
    await dragPost("discordOutput.value.length", "copy", false);
    await expectCopy("drag", false);
    await dragPost("5", "move", false);
    await expectCopy("drag_part", false);
    await dragPost("5", "none", false);
    await dragPost("5", "move", true);
    await expectTracked("cancelled and internal drags", []);
    await evalJs(`
      navigator.clipboard.writeText = async () => { throw new Error("blocked"); };
      discordOutput.value += " edited";
    `);
    await send("Runtime.evaluate", { expression: "copyBtn.click()", userGesture: true });
    await sleep(100);
    await expectCopy("button", true);
    await evalJs('style.dispatchEvent(new Event("change"))'); // regenerates the post
    const transportRows = Array.from({ length: 2 }, () => ["Transport", "Lvl 11", "+358%", "\u2014"]);
    const desktopStorageRows = ["Combat", "Combat", "Weapon", "Weapon", "Combat", "Weapon", "Combat", "Miner"]
      .map((type) => [type, "Lvl 11", "+358%", "\u2014"]);
    // Eight stored cards, then the smaller Carried Artifacts card.
    const socialPanelRows = [
      ["Combat", "+358%"], ["Weapon", "+360%"], ["Weapon", "+360%"], ["Weapon", "+360%"], ["Weapon", "+360%"],
      ["Shield", "+360%"], ["Shield", "+358%"], ["Shield", "+360%"], ["Shield", "+360%"],
    ].map(([type, boost]) => [type, "Lvl 11", boost, "\u2014"]);
    // The cyan scrollbar touches the last card's QS badge. The cut-off top row has no boost to read.
    const scrolledQsRows = [
      ["Shield", "+360%", "\u2014"], ["Shield", "+358%", "\u2014"], ["Shield", "+360%", "\u2014"],
      ["Combat", "+358%", "Light QS: Fortify"], ["Shield", "+360%", "\u2014"],
    ].map(([type, boost, qs]) => [type, "Lvl 11", boost, qs]);
    const expectedByFile = {
      "23305_arrakis.png": [
        ["Miner", "Lvl 9", "+258%", "—"],
        ["Combat", "Lvl 9", "+258%", "—"],
        ["Drone", "Lvl 9", "+258%", "—"],
        ["Combat", "Lvl 10", "+358%", "—"],
        ["Shield", "Lvl 10", "+358%", "—"],
        ["Weapon", "Lvl 11", "+258%", "—"],
      ],
      "23304_arrakis_1.png": [
        ["Miner", "Lvl 9", "+258%", "—"],
        ["Miner", "Lvl 11", "+258%", "—"],
        ["Drone", "Lvl 11", "+360%", "Dark QS: Cerberus Drone"],
      ],
      "23303_gauss_1.png": [
        ["Drone", "Lvl 9", "+258%", "—"],
        ["Shield", "Lvl 11", "+258%", "—"],
        ["Drone", "Lvl 11", "+360%", "Dark QS: Decoy Drone"],
      ],
      "23309_storage_station.png": [
        ["Shield", "Lvl 10", "+358%", "—"],
        ["Drone", "Lvl 9", "+258%", "—"],
        ["Combat", "Lvl 9", "+258%", "—"],
        ["Combat", "Lvl 10", "+358%", "—"],
      ],
      "23311_storage_scrolled.png": [
        ["Shield", "Lvl 10", "+358%", "—"],
        ["Drone", "Lvl 9", "+258%", "—"],
        ["Combat", "Lvl 9", "+258%", "—"],
        ["Combat", "Lvl 10", "+358%", "—"],
        ["Drone", "Lvl 11", "+360%", "Dark QS: Decoy Drone"],
        ["Drone", "Lvl 11", "+360%", "Dark QS: Cerberus Drone"],
      ],
      "stacked-shipments.png": transportRows,
      "shipments-panel.png": transportRows,
      "desktop-shipments.png": transportRows,
      "desktop-storage.png": desktopStorageRows,
      "desktop-storage-second-view.png": desktopStorageRows,
      "desktop-storage-third-view.png": desktopStorageRows,
      "desktop-storage-social-panel.png": socialPanelRows,
      "desktop-storage-scrolled-qs.png": scrolledQsRows,
      "timed-artifact-cards.png": [
        ["Drone", "Lvl 11", "+360%", "Dark QS: Decoy Drone"],
        ["Shield", "Lvl 11", "+358%", "\u2014"],
        ["Shield", "Lvl 10", "+358%", "\u2014"],
      ],
      "artifact-container.png": ["Combat", "Drone", "Combat", "Miner", "Shield", "Miner", "Shield", "Shield"]
        .map((type) => [type, "Lvl 11", "+358%", "\u2014"]),
    };

    const failures = [];
    const expectedTitles = {
      "23303_gauss_1.png": "1f - Gauss I",
      "23304_arrakis_1.png": "1a - Arrakis I",
      "23305_arrakis.png": "1a - Arrakis",
      "shipments-panel.png": "1a - Arrakis",
      "desktop-shipments.png": "1a - Arrakis",
      "desktop-storage.png": "Artifact Storage Station",
      "desktop-storage-second-view.png": "Artifact Storage Station",
      "desktop-storage-third-view.png": "Artifact Storage Station",
      "artifact-container.png": "Artifact Container",
    };
    for (const [fname, expRows] of Object.entries(expectedByFile)) {
      if (missingSamples.has(fname)) continue;
      const card = rowsText.find((c) => (c.meta || "").includes(fname));
      if (!card) {
        failures.push(`Missing result card for ${fname}`);
        continue;
      }
      if (JSON.stringify(card.rows) !== JSON.stringify(expRows)) {
        failures.push(
          `Mismatch in ${fname}:\n  expected: ${JSON.stringify(expRows)}\n  actual:   ${JSON.stringify(card.rows)}`
        );
      }
      if (expectedTitles[fname] && card.title !== expectedTitles[fname]) {
        failures.push(`Wrong title for ${fname}: ${card.title}`);
      }
    }
    if (failures.length) {
      throw new Error("E2E assertions failed:\n" + failures.join("\n"));
    }

    const storagePng = fs.readFileSync(
      path.join(PROJECT_ROOT, "tests", "fixtures", "desktop-storage-third-view.png")
    ).toString("base64");
    await evalJs(`
      (async () => {
        document.getElementById("clearBtn").click();
        const png = await (await fetch("data:image/png;base64,${storagePng}")).blob();
        const bitmap = await createImageBitmap(png);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(bitmap.width * 0.9);
        canvas.height = Math.round(bitmap.height * 0.9);
        canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        const scaled = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        const blankCanvas = document.createElement("canvas");
        const blankContext = blankCanvas.getContext("2d");
        blankContext.fillStyle = "white";
        blankContext.fillRect(0, 0, blankCanvas.width, blankCanvas.height);
        const blank = await new Promise((resolve) => blankCanvas.toBlob(resolve, "image/png"));
        const upload = new DataTransfer();
        upload.items.add(new File([blank], "blank.png", { type: "image/png" }));
        const fileInput = document.getElementById("fileInput");
        fileInput.files = upload.files;
        fileInput.dispatchEvent(new Event("change"));
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File([scaled], "image.png", { type: "image/png" }));
        window.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
        document.getElementById("scanBtn").click();
      })()
    `);
    let pasteStatus = "";
    for (let i = 0; i < 80; i++) {
      pasteStatus = await evalJs('document.getElementById("status").textContent');
      if (/^(Done|Scan failed)/.test(pasteStatus)) break;
      await sleep(250);
    }
    const pastedRows = await evalJs(`
      Array.from(document.querySelectorAll(".planet-card tbody tr"), tr =>
        Array.from(tr.querySelectorAll("td"), td => td.textContent.trim()))
    `);
    if (!pasteStatus.startsWith("Done") || JSON.stringify(pastedRows) !== JSON.stringify(desktopStorageRows)) {
      throw new Error("Resized desktop clipboard scan failed: " + pasteStatus + " " + JSON.stringify(pastedRows));
    }
    await expectTracked("uploaded and pasted scan", [
      ["scan_started", { source: "mixed", installed: false }],
      ["scan_outcome", { result: "artifacts_found", screen: "storage", screenshot_count: 2, unknown_qs: 0 }],
    ]);
    // Dismissing the Install App prompt must not credit the button for a later install from the browser menu
    for (const [outcome, via] of [["dismissed", "browser"], ["accepted", "button"]]) {
      await evalJs(`
        window.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), {
          prompt() {}, userChoice: Promise.resolve({ outcome: "${outcome}" }),
        }));
        document.getElementById("installBtn").click();
      `);
      await sleep(100);
      await evalJs('window.dispatchEvent(new Event("appinstalled"))');
      await expectTracked(`install after ${outcome} prompt`, [["app_installed", { via }]]);
    }
    const visibleWarning = await evalJs(`
      (() => {
        const warning = document.querySelector("#scanWarnings .status.error");
        return warning?.checkVisibility() &&
          warning.textContent === "blank.png: No artifacts detected in this screenshot.";
      })()
    `);
    if (!visibleWarning) throw new Error("Expected a visible warning for the blank screenshot");

    // At other sizes, ships and the level rings in the friends list used to pass as boost pills,
    // digits inside a real pill were read as a second artifact, and level 11 was read as 10 or 1.
    for (const [name, expected] of [
      ["desktop-storage-social-panel.png", socialPanelRows],
      ["desktop-storage-scrolled-qs.png", scrolledQsRows],
      ["artifact-container.png", expectedByFile["artifact-container.png"]],
    ]) {
      const png = fs.readFileSync(path.join(PROJECT_ROOT, "tests", "fixtures", name)).toString("base64");
      const scans = await evalJs(`
        (async () => {
          const src = document.querySelector('script[type="module"]').textContent.match(/scanner\\.js\\?v=\\d+/)[0];
          const { loadQsTemplates, scanScreenshotFile } = await import("./" + src);
          const templates = await loadQsTemplates();
          const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64,${png}")).blob());
          const scans = [];
          for (const scale of [1.1, 1.28, 1.5, 1.72, 1.92]) {
            const canvas = document.createElement("canvas");
            canvas.width = Math.round(bitmap.width * scale);
            canvas.height = Math.round(bitmap.height * scale);
            canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
            const file = new File([blob], "scaled.png", { type: "image/png" });
            const { artifacts } = await scanScreenshotFile(file, templates, { includeDebug: false });
            scans.push([scale, artifacts.map((a) => [a.type, "Lvl " + a.level, "+" + a.boost_pct + "%",
              a.qs_polarity ? a.qs_polarity + " QS: " + a.qs_tech : "\u2014"])]);
          }
          return scans;
        })()
      `);
      for (const [scale, rows] of scans) {
        if (JSON.stringify(rows) !== JSON.stringify(expected)) {
          throw new Error(`${name} scan failed at ${scale}x: ${JSON.stringify(rows)}`);
        }
      }
    }

    // Shipments that cannot be selected are drawn faded, including their Light QS badges. A freshly started
    // OCR engine also joins parts of the hexagon to the row's text here, which used to misplace the boost
    // crop, so each scan imports its own copy of the scanner to get a new engine.
    const fadedQsRows = [["Combat", "Dark", "Fortify"], ["Combat", "Light", "Fortify"], ["Drone", "Light", "Cerberus Drone"]];
    const fadedLightRows = [["Shield", "Light", "Mirror Shield"], ["Drone", "Light", "Decoy Drone"]];
    // Selectable rows have brighter digits. The boost crop used to clip the first one, so 358% read as 58%
    // and 360% as 160%.
    const selectedRows = [["Weapon", "Dark", "Laser"], ["Combat", "Dark", "Fortify"],
      ["Combat", "Dark", "Delta Rocket"], ["Combat", "Light", "Fortify"]];
    const selectedShieldRows = [["Shield", "Dark", "Mirror Shield", 360], ["Combat", "Dark", "Delta Rocket"],
      ["Combat", "Light", "Fortify"], ["Shield", "Light", "Mirror Shield", 360], ["Miner", "Light", "Crunch"]];
    // A saved debug image has green/yellow/magenta outlines over a brighter selected row: the outline
    // cuts the first letter of COMBAT and LEVEL, and the selected row's Dark badge is lighter grey.
    const annotatedRows = [["Weapon", "Dark", "Laser"], ["Combat", "Dark", "Fortify"]];
    // The cases with a fourth value paint over the other rows, which leaves less row spacing to measure.
    for (const [name, scale, expected, hidden] of [
      ...[1, 1.5].flatMap((scale) => [
        ["shipments-selected.png", scale, selectedRows],
        ["shipments-selected-shield.png", scale, selectedShieldRows],
        ["shipments-annotated.png", scale, annotatedRows],
      ]),
      // The gap above the transport's own shipments must not be taken for the row spacing.
      ["shipments-selected.png", 1, [0, 1, 3].map((i) => selectedRows[i]), [4, 264, 560, 110]],
      ["shipments-selected.png", 1, [0, 3].map((i) => selectedRows[i]), [4, 164, 560, 210]],
      ["shipments-dimmed-qs.png", 1, fadedQsRows],
      ["shipments-dimmed-qs.png", 1.5, fadedQsRows],
      ["shipments-dimmed-light-qs.png", 1, fadedLightRows],
      ["shipments-dimmed-light-qs.png", 1.28, fadedLightRows],
      ["shipments-dimmed-qs.png", 1, fadedQsRows.slice(2), [8, 60, 565, 204]],
      ["shipments-dimmed-qs.png", 1.5, fadedQsRows.slice(2), [8, 60, 565, 204]],
      ["shipments-dimmed-light-qs.png", 1, fadedLightRows.slice(0, 1), [40, 223, 560, 110]],
    ]) {
      const png = fs.readFileSync(path.join(PROJECT_ROOT, "tests", "fixtures", name)).toString("base64");
      const rows = await evalJs(`
        (async () => {
          const { loadQsTemplates, scanScreenshotFile } = await import("./scanner.js?fresh=${name}-${scale}-${expected.length}");
          const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64,${png}")).blob());
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(bitmap.width * ${scale});
          canvas.height = Math.round(bitmap.height * ${scale});
          canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          const hidden = ${JSON.stringify(hidden || null)};
          if (hidden) {
            canvas.getContext("2d").fillStyle = "#12191f";
            canvas.getContext("2d").fillRect(...hidden.map((v) => v * ${scale}));
          }
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
          const file = new File([blob], "faded.png", { type: "image/png" });
          const { artifacts } = await scanScreenshotFile(file, await loadQsTemplates(), { includeDebug: false });
          return artifacts.map((a) => [a.type, a.qs_polarity, a.qs_tech, a.level, a.boost_pct]);
        })()
      `);
      if (JSON.stringify(rows) !== JSON.stringify(expected.map(([type, polarity, tech, boost = 358]) => [type, polarity, tech, 11, boost]))) {
        throw new Error(`${name} scan failed at ${scale}x: ${JSON.stringify(rows)}`);
      }
    }

    // A reused OCR engine reads the full-page weight with an extra leading digit ("140 tons").
    // Scanning the annotated fixture twice in one module keeps the same OCR worker, as the
    // page does on a second scan or multi-file upload. Both scans must still resolve Lvl 11.
    const annotatedPng = fs.readFileSync(path.join(PROJECT_ROOT, "tests", "fixtures", "shipments-annotated.png")).toString("base64");
    const reusedScans = await evalJs(`
      (async () => {
        const { loadQsTemplates, scanScreenshotFile } = await import("./scanner.js?reuse-annotated");
        const templates = await loadQsTemplates();
        const scans = [];
        for (let i = 0; i < 2; i++) {
          const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64,${annotatedPng}")).blob());
          const blob = await new Promise((resolve) => {
            const canvas = document.createElement("canvas");
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            canvas.getContext("2d").drawImage(bitmap, 0, 0);
            canvas.toBlob(resolve, "image/png");
          });
          const file = new File([blob], "reused.png", { type: "image/png" });
          const { artifacts } = await scanScreenshotFile(file, templates, { includeDebug: false });
          scans.push(artifacts.map((a) => [a.type, a.qs_polarity, a.qs_tech, a.level, a.boost_pct]));
        }
        return scans;
      })()
    `);
    const expectedAnnotated = annotatedRows.map(([type, polarity, tech, boost = 358]) =>
      [type, polarity, tech, 11, boost]);
    if (JSON.stringify(reusedScans) !== JSON.stringify([expectedAnnotated, expectedAnnotated])) {
      throw new Error(`Annotated scan with reused OCR failed: ${JSON.stringify(reusedScans)}`);
    }

    // A slightly brighter faded Light badge must not be mistaken for a brighter Dark badge.
    const dimmedLightPng = fs.readFileSync(path.join(PROJECT_ROOT, "tests", "fixtures", "shipments-dimmed-light-qs.png")).toString("base64");
    const brightFadedRows = await evalJs(`
      (async () => {
        const { loadQsTemplates, scanScreenshotFile } = await import("./scanner.js?bright-faded-light");
        const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64,${dimmedLightPng}")).blob());
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const d = img.data;
        for (let i = 0; i < d.length; i += 4) {
          d[i] = Math.min(255, Math.round(d[i] * 1.15));
          d[i + 1] = Math.min(255, Math.round(d[i + 1] * 1.15));
          d[i + 2] = Math.min(255, Math.round(d[i + 2] * 1.15));
        }
        ctx.putImageData(img, 0, 0);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        const file = new File([blob], "bright-faded.png", { type: "image/png" });
        const { artifacts } = await scanScreenshotFile(file, await loadQsTemplates(), { includeDebug: false });
        return artifacts.map((a) => [a.type, a.qs_polarity, a.qs_tech, a.level, a.boost_pct]);
      })()
    `);
    const expectedBrightFaded = [
      ["Shield", "Light", "Mirror Shield", 11, 358],
      ["Drone", "Light", "Decoy Drone", 11, 358],
    ];
    if (brightFadedRows.length !== expectedBrightFaded.length || brightFadedRows.some((row, i) => {
      const [type, polarity, tech, level, boost] = row;
      const [wantType, wantPolarity, wantTech, wantLevel, wantBoost] = expectedBrightFaded[i];
      const badgeOk = polarity == null || (polarity === wantPolarity && tech === wantTech);
      return type !== wantType || level !== wantLevel || boost !== wantBoost || !badgeOk;
    })) {
      throw new Error(`Bright faded Light badges misread: ${JSON.stringify(brightFadedRows)}`);
    }

    // At these sizes the OCR box of the SHIPMENTS title reaches down into the planet name.
    for (const [name, scale] of [
      ["shipments-panel.png", 0.85], ["desktop-shipments.png", 0.95], ["desktop-shipments.png", 1.1],
    ]) {
      const png = fs.readFileSync(path.join(PROJECT_ROOT, "tests", "fixtures", name)).toString("base64");
      const planet = await evalJs(`
        (async () => {
          const { loadQsTemplates, scanScreenshotFile } = await import("./scanner.js?planet");
          const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64,${png}")).blob());
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(bitmap.width * ${scale});
          canvas.height = Math.round(bitmap.height * ${scale});
          canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
          const file = new File([blob], "planet.png", { type: "image/png" });
          return (await scanScreenshotFile(file, await loadQsTemplates(), { includeDebug: false })).planet;
        })()
      `);
      if (planet !== "1a - Arrakis") throw new Error(`Wrong planet for ${name} at ${scale}x: ${planet}`);
    }

    // No storage screenshot with a yellow artifact exists, so paste a Shipments Transport hexagon
    // over the first Artifact Container card. The second card stays an orange Drone.
    const [containerPng, transportPng] = ["artifact-container.png", "stacked-shipments.png"].map((name) =>
      fs.readFileSync(path.join(PROJECT_ROOT, "tests", "fixtures", name)).toString("base64"));
    await evalJs(`
      (async () => {
        document.getElementById("clearBtn").click();
        const load = async (b64) =>
          createImageBitmap(await (await fetch("data:image/png;base64," + b64)).blob());
        const container = await load("${containerPng}");
        const shipments = await load("${transportPng}");
        const canvas = document.createElement("canvas");
        canvas.width = container.width;
        canvas.height = container.height;
        const context = canvas.getContext("2d");
        context.drawImage(container, 0, 0);
        // Erase the green hexagon with a strip of plain card background, then add the yellow one.
        // Its bottom edge is left out because the Shipments boost pill covers it.
        context.drawImage(container, 60, 235, 78, 30, 60, 268, 78, 90);
        context.drawImage(shipments, 311, 18, 72, 57, 63, 271, 72, 57);
        const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        const upload = new DataTransfer();
        upload.items.add(new File([png], "yellow-storage.png", { type: "image/png" }));
        const fileInput = document.getElementById("fileInput");
        fileInput.files = upload.files;
        fileInput.dispatchEvent(new Event("change"));
        const format = document.getElementById("style");
        format.value = "scannable";
        format.dispatchEvent(new Event("change"));
        document.getElementById("scanBtn").click();
      })()
    `);
    let yellowStatus = "";
    for (let i = 0; i < 80; i++) {
      yellowStatus = await evalJs('document.getElementById("status").textContent');
      if (/^(Done|Scan failed)/.test(yellowStatus)) break;
      await sleep(250);
    }
    const yellowRows = await evalJs(`
      Array.from(document.querySelectorAll(".planet-card tbody tr"), tr =>
        Array.from(tr.querySelectorAll("td"), td => td.textContent.trim()))
    `);
    const expectedYellowRows = ["Transport", "Drone", "Combat", "Miner", "Shield", "Miner", "Shield", "Shield"]
      .map((type) => [type, "Lvl 11", "+358%", "\u2014"]);
    if (!yellowStatus.startsWith("Done") || JSON.stringify(yellowRows) !== JSON.stringify(expectedYellowRows)) {
      throw new Error("Yellow storage artifact scan failed: " + yellowStatus + " " + JSON.stringify(yellowRows));
    }
    const yellowPost = await evalJs('document.getElementById("discordOutput").value');
    if (!yellowPost.includes("🟡 **Transport**") || !yellowPost.includes("🟠 **Drone**")) {
      throw new Error("Wrong Transport or Drone emoji in the Discord post:\n" + yellowPost);
    }

    // The QS match bonus needs template types to use the scanner's own type names.
    const qsTypes = await evalJs(`
      (async () => {
        const src = document.querySelector('script[type="module"]').textContent.match(/scanner\\.js\\?v=\\d+/)[0];
        const { loadQsTemplates } = await import("./" + src);
        return Object.fromEntries((await loadQsTemplates()).map((t) => [t.id, t.artifactType]));
      })()
    `);
    if (qsTypes.TradeBurst !== "Transport" || Object.values(qsTypes).includes("Trade")) {
      throw new Error("Trade-slot techs should use the Transport type: " + JSON.stringify(qsTypes));
    }

    // "Looking for" picks: pure selection, hold-back and formatting rules
    const pickFailures = await evalJs(`
      (async () => {
        const src = document.querySelector('script[type="module"]').textContent.match(/scanner\\.js\\?v=\\d+/)[0];
        const { splitOffers, formatDiscordMessage, normalizeLookingFor, loadQsBoosts } = await import("./" + src);
        const failures = [];
        const check = (name, actual, expected) => {
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            failures.push(name + "\\n  expected: " + JSON.stringify(expected) + "\\n  actual:   " + JSON.stringify(actual));
          }
        };
        const boosts = await loadQsBoosts();
        const art = (type, qs_polarity = null, qs_tech = null, level = 11, boost_pct = 358) =>
          ({ type, level, boost_pct, qs_polarity, qs_tech, qty: 1 });
        const pick = (types, keys, limits = {}) => {
          const state = normalizeLookingFor({ types, boosts: keys, ...limits }, boosts);
          return { ...state, boosts: boosts.filter((b) => state.boosts.includes(b.key)) };
        };
        const label = (a) => [a.type, a.qs_polarity, a.qs_tech, a.level].filter(Boolean).join(" ");
        const keptBy = (items, picks) => splitOffers(items, picks, boosts).kept.map(label);

        check("24 boosts", boosts.length, 24);
        check("12 Light boosts", boosts.filter((b) => b.polarity === "Light").length, 12);
        check("unique boosts", new Set(boosts.map((b) => b.key)).size, 24);

        const decoy = art("Drone", "Dark", "Decoy Drone", 11, 360);
        const shield = art("Shield");
        const held = [art("Weapon"), art("Weapon", "Dark", "Laser", 2, 10), art("Miner", "Light", "Crunch")];
        const items = [decoy, ...held, shield];
        const picks = pick(["Weapon"], ["Light:Crunch", "Dark:Laser"], { minLevel: 10, maxLevel: 11, minBoost: 300 });
        const { offered, kept, unrecognised } = splitOffers(items, picks, boosts);
        check("kept", kept, held);
        check("nothing unrecognised", unrecognised, []);
        const post = (list, style, lookingFor, includeCredit) =>
          formatDiscordMessage(list, { style, lookingFor, includeCredit }).split("\\n");
        const nearby = [
          art("Weapon", null, null, 11, 99),
          { ...art("Weapon", null, null, 11, 100), qty: 2 },
          { ...art("Weapon", null, null, 11, 120), qty: 3 },
        ];
        for (const style of ["scannable", "compact", "table"]) {
          const lines = post(nearby, style);
          const rangeLine = lines.find((line) => line.includes("+100%\u2013+120%")) || "";
          check(style + " grouped boost count", /5[x\u00d7]/.test(rangeLine), true);
          check(style + " boost outside range", lines.some((line) => line.includes("+99%")), true);
        }
        check("boosts 60 points apart stay separate",
          post([art("Weapon", null, null, 11, 360), art("Weapon", null, null, 11, 300)], "scannable").slice(2),
          ["• 1× 🔴 **Weapon** \`+360%\`", "• 1× 🔴 **Weapon** \`+300%\`"]);
        check("boosts 20 points apart share a row",
          post([art("Weapon", null, null, 11, 100), art("Weapon", null, null, 11, 80)], "scannable").slice(2),
          ["• 2× 🔴 **Weapon** \`+80%–+100%\`"]);
        check("unread boost stays separate",
          post([art("Weapon", null, null, 11, 10), art("Weapon", null, null, 11, 0)], "scannable").slice(2),
          ["• 1× 🔴 **Weapon** \`+10%\`", "• 1× 🔴 **Weapon**"]);
        for (const style of ["scannable", "compact"]) {
          const sfa = formatDiscordMessage([decoy], { style, lookingFor: picks, serverTechEmojis: true });
          check(style + " SFA offer", sfa.includes(":6DecoyDrone:") && !sfa.includes("Decoy Drone"), true);
          check(style + " SFA wants", sfa.includes(":3Laser:") && sfa.includes(":2Crunch:"), true);
          check(style + " SFA polarity", !/Dark|Light/.test(sfa), true);
        }
        const sfaScannable = formatDiscordMessage([decoy, shield], {
          lookingFor: picks, serverTechEmojis: true,
        });
        check("SFA scannable rows", sfaScannable.split("\\n").filter((line) => line.startsWith("•")), [
          "• 🔵 \u2003\u2004 \u2003\u2004 1× \`+358%\`",
          "• 🟠 :6DecoyDrone: ⬛ 1× \`+360%\`",
          "• 🔴 **Any Weapon**",
          "• 🔴 :3Laser: ⬛",
          "• 🟣 :2Crunch: ⬜",
        ]);
        const sfaUnknown = formatDiscordMessage([art("Drone", "Dark", "Unknown")], {
          serverTechEmojis: true,
        });
        check("SFA unmapped tech fallback", sfaUnknown.includes("🟠 **Unknown** ⬛ 1×"), true);
        const credit = "-# Scanned with [HS Artifact Scanner](<https://www.gebrial.ca/hades-star-artifacts/>)";
        const scannableWts = [
          "### WTS Artifacts (2)",
          "**Lvl 11**",
          "• 1× 🔵 **Shield** \`+358%\`",
          "• 1× 🟠 **Drone** \`+360%\` — ⬛ **Decoy Drone**",
        ];
        const scannableWtb = [
          "**WTB** (Lvl 10-11, +300% or more)",
          "• 🔴 **Weapon**",
          "• 🔴 ⬛ **Laser**",
          "• 🟣 ⬜ **Crunch**",
        ];
        check("scannable", post(offered, "scannable", picks), [...scannableWts, "", ...scannableWtb]);
        check("scannable credit", post(offered, "scannable", picks, true), [...scannableWts, "", ...scannableWtb, credit]);
        check("scannable all held", post([], "scannable", picks), scannableWtb);
        check("scannable no picks", post(offered, "scannable", pick([], [], { minLevel: 10, minBoost: 300 })), scannableWts);
        check("light marker", post([art("Miner", "Light", "Crunch")], "scannable")[2],
          "• 1× 🟣 **Miner** \`+358%\` — ⬜ **Crunch**");
        const compactWtb = "**[WTB]** (Lvl 10-11, +300% or more) Weapon, Dark Laser, Light Crunch";
        check("compact", post(offered, "compact", picks, true), [
          "**[WTS] Artifacts (2 total)**",
          "• **Lvl 11:** 1x Shield (+358%), 1x Drone (+360%, Dark QS: Decoy Drone)",
          compactWtb,
          credit,
        ]);
        check("compact all held", post([], "compact", picks), [compactWtb]);
        const tableWtb = ["**WTB** (Lvl 10-11, +300% or more)", "• Weapon", "• Dark Laser", "• Light Crunch"];
        const table = post(offered, "table", picks, true);
        check("table heading", table[0], "### WTS Artifacts (2)");
        check("table tail", table.slice(table.lastIndexOf("\`\`\`") + 1), [...tableWtb, credit]);
        check("table all held", post([], "table", picks), tableWtb);
        check("nothing scanned", post([], "scannable"), ["No artifacts detected."]);

        const limits = (l) => post([], "scannable", pick(["Weapon"], [], l))[0];
        check("no limits", limits({}), "**WTB**");
        check("min level", limits({ minLevel: 10 }), "**WTB** (Lvl 10+)");
        check("max level", limits({ maxLevel: 9 }), "**WTB** (Lvl 1-9)");
        check("one level", limits({ minLevel: 11, maxLevel: 11 }), "**WTB** (Lvl 11)");
        check("top level", limits({ minLevel: 12 }), "**WTB** (Lvl 12)");
        check("every level", limits({ minLevel: 1, maxLevel: 12 }), "**WTB**");
        check("boost only", limits({ minBoost: 300 }), "**WTB** (+300% or more)");

        const lasers = [
          art("Weapon"), art("Weapon", "Light", "Laser"), art("Weapon", "Dark", "Laser"),
          art("Weapon", "Dark", "Laser", 1, 5), art("Weapon", "Dark", "Rocket Launcher"),
        ];
        check("Dark Laser", keptBy(lasers, pick([], ["Dark:Laser"])), ["Weapon Dark Laser 11", "Weapon Dark Laser 1"]);
        check("Light Laser", keptBy(lasers, pick([], ["Light:Laser"])), ["Weapon Light Laser 11"]);
        check("type keeps all", keptBy(lasers, pick(["Weapon"], [])), lasers.map(label));
        check("limits do not hold back", keptBy(lasers, pick([], ["Dark:Laser"], { minLevel: 12, minBoost: 900 })),
          ["Weapon Dark Laser 11", "Weapon Dark Laser 1"]);
        check("limits do not hold back types", keptBy(lasers, pick(["Weapon"], [], { maxLevel: 1, minBoost: 900 })), lasers.map(label));
        check("limits alone keep nothing", keptBy(lasers, pick([], [], { minLevel: 1, minBoost: 1 })), []);
        const legacy = [art("Support"), art("Trade"), art("Support", "Light", "Unknown")];
        check("Combat keeps Support", keptBy(legacy, pick(["Combat"], [])), ["Support 11", "Support Light Unknown 11"]);
        check("Transport keeps Trade", keptBy(legacy, pick(["Transport"], [])), ["Trade 11"]);
        check("unrecognised Support", keptBy(legacy, pick([], ["Dark:Fortify"])), ["Support Light Unknown 11"]);
        const unknown = [art("Weapon", "Dark", "Unknown"), art("Weapon", "Light", null), art("Drone", "Dark", "Unknown"), art("Weapon")];
        const split = splitOffers(unknown, pick([], ["Dark:Laser"]), boosts);
        check("unrecognised kept", split.kept, unknown.slice(0, 2));
        check("unrecognised flagged", split.unrecognised, unknown.slice(0, 2));
        // A badge read as a tech its type has no QS boost for is a misread too
        const misread = [art("Weapon", "Dark", "Battery"), art("Weapon", "Dark", "Decoy Drone")];
        const readable = [art("Weapon", "Dark", "Rocket Launcher"), art("Drone", "Dark", "Battery")];
        const misreadSplit = splitOffers([...misread, ...readable], pick([], ["Dark:Laser"]), boosts);
        check("misread flagged", misreadSplit.unrecognised, misread);
        check("misread offers the rest", misreadSplit.offered, readable);
        const wrongType = splitOffers([art("Drone", "Dark", "Laser")], pick([], ["Dark:Laser"]), boosts);
        check("right tech on a misread type", [wrongType.kept.length, wrongType.unrecognised.length], [1, 0]);
        check("unrecognised offered without picks", keptBy(unknown, pick([], [])), []);

        const empty = { types: [], boosts: [], minLevel: 0, maxLevel: 0, minBoost: 0 };
        for (const raw of [null, "x", 5, [], { types: "Weapon", boosts: {}, minLevel: "abc", maxLevel: 13, minBoost: -4 },
          { types: ["Gone", null], boosts: ["Dark:Gone", 3] }]) {
          check("normalize " + JSON.stringify(raw), normalizeLookingFor(raw, boosts), empty);
        }
        return failures;
      })()
    `);
    if (pickFailures.length) throw new Error("Looking-for rules failed:\n" + pickFailures.join("\n"));

    // The same picker through the page, on the yellow storage scan above
    const pickerState = () => evalJs(`({
      post: document.getElementById("discordOutput").value,
      count: document.getElementById("totalCount").textContent,
      kept: document.getElementById("keptSummary").textContent,
      open: document.getElementById("lookingFor").open,
      summary: document.getElementById("lookingForSummary").textContent,
      pressed: Array.from(document.querySelectorAll('.pick[aria-pressed="true"]'), (b) => b.dataset.key),
      limits: ["wantMinLevel", "wantMaxLevel", "wantMinBoost"].map((id) => document.getElementById(id).value),
      stored: localStorage.getItem("hs_looking_for"),
    })`);
    const clickPick = (key) => evalJs(`document.querySelector('.pick[data-key="${key}"]').click()`);
    const setField = (id, value, event) => evalJs(`
      (() => {
        const el = document.getElementById("${id}");
        el.value = "${value}";
        el.dispatchEvent(new Event("${event}"));
      })()
    `);
    const expectPicker = async (name, expected) => {
      const actual = await pickerState();
      for (const [key, value] of Object.entries(expected)) {
        if (JSON.stringify(actual[key]) !== JSON.stringify(value)) {
          throw new Error(`Picker (${name}): expected ${key} ${JSON.stringify(value)}, got ${JSON.stringify(actual[key])}`);
        }
      }
    };
    const waitForScan = async () => {
      let status = "";
      for (let i = 0; i < 180; i++) {
        status = await evalJs('document.getElementById("status").textContent');
        if (/^(Done|Scan failed)/.test(status)) break;
        await sleep(250);
      }
      if (!status.startsWith("Done")) throw new Error("Scan for the picker test failed: " + status);
    };
    const reload = async (pickCount = 30) => {
      await evalJs("window.beforeReload = true");
      await send("Page.reload");
      for (let i = 0; i < 80; i++) {
        await sleep(250);
        const ready = await evalJs(`!window.beforeReload && document.querySelectorAll(".pick").length === ${pickCount} &&
          document.getElementById("status").textContent.includes("Ready")`).catch(() => false);
        if (ready) return;
      }
      throw new Error("The page did not become ready after a reload");
    };

    const layout = await evalJs(`
      (() => {
        const picker = document.getElementById("lookingFor");
        const picks = Array.from(picker.querySelectorAll(".pick"));
        return {
          summaryVisible: picker.querySelector("summary").checkVisibility(),
          folded: !picker.open && !picks.some((b) => b.checkVisibility()),
          abovePost: Boolean(picker.compareDocumentPosition(document.getElementById("discordOutput")) & 4),
          picks: picks.length,
          names: new Set(picks.map((b) => b.getAttribute("aria-label") || b.textContent)).size,
          icons: Array.from(picker.querySelectorAll("img")).filter((i) => i.complete && i.naturalWidth).length,
        };
      })()
    `);
    if (JSON.stringify(layout) !== JSON.stringify({ summaryVisible: true, folded: true, abovePost: true, picks: 30, names: 30, icons: 12 })) {
      throw new Error("Unexpected picker layout: " + JSON.stringify(layout));
    }

    const openPicker = () => evalJs('document.querySelector("#lookingFor > summary").click()');
    await openPicker();
    await expectPicker("no picks", {
      open: true, summary: "nothing picked yet", post: yellowPost, count: "8", kept: "", pressed: [], limits: ["0", "0", ""] });
    await setField("wantMinLevel", 10, "change");
    await setField("wantMinBoost", 300, "input");
    await expectPicker("limits only", { post: yellowPost, count: "8", kept: "" });
    await clickPick("Shield");
    await clickPick("Dark:DecoyDrone");
    await expectPicker("picks", {
      count: "5",
      kept: "Keeping 3 artifacts you are looking for out of this post.",
      pressed: ["Shield", "Dark:DecoyDrone"],
      open: true,
      summary: "Shield, Dark Decoy Drone (Lvl 10+, +300% or more)",
    });
    const pickedPost = (await pickerState()).post;
    if (!pickedPost.startsWith("### WTS Artifacts (5)\n") || pickedPost.includes("× 🔵") || !pickedPost.endsWith(
      "\n\n**WTB** (Lvl 10+, +300% or more)\n• 🔵 **Shield**\n• 🟠 ⬛ **Decoy Drone**")) {
      throw new Error("Wrong post after picking:\n" + pickedPost);
    }
    await setField("wantMaxLevel", 9, "change");
    await expectPicker("max below min", { limits: ["9", "9", "300"] });
    await clickPick("Shield");
    await expectPicker("unpicked", { count: "8", kept: "", pressed: ["Dark:DecoyDrone"] });

    // The boost field keeps what is being typed until it loses focus
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await evalJs('document.getElementById("wantMinBoost").focus()');
    await setField("wantMinBoost", 1000, "input");
    await expectPicker("typing a boost", { limits: ["9", "9", "1000"] });
    await evalJs('document.getElementById("wantMinBoost").blur()');
    await expectPicker("typed boost", { limits: ["9", "9", "999"] });
    await setField("wantMinBoost", 300, "input");

    // Picks survive a reload and apply to the next scan
    await send("Page.enable");
    await reload();
    await expectPicker("reload", {
      open: false, summary: "Dark Decoy Drone (Lvl 9, +300% or more)", pressed: ["Dark:DecoyDrone"], limits: ["9", "9", "300"] });
    const { root: newRoot } = await send("DOM.getDocument");
    const { nodeId: newInput } = await send("DOM.querySelector", { nodeId: newRoot.nodeId, selector: "#fileInput" });
    await send("DOM.setFileInputFiles", {
      nodeId: newInput,
      files: [path.join(PROJECT_ROOT, "tests", "fixtures", "timed-artifact-cards.png")],
    });
    await sleep(300);
    await evalJs('document.getElementById("scanBtn").click()');
    await waitForScan();
    await expectPicker("scan after reload", { count: "2", kept: "Keeping 1 artifact you are looking for out of this post." });
    await clickPick("Shield");
    await expectPicker("everything held back", {
      count: "0",
      post: "**WTB** (Lvl 9, +300% or more)\n• 🔵 **Shield**\n• 🟠 ⬛ **Decoy Drone**",
    });

    await openPicker();

    // Comfortable tap targets and no sideways overflow on a narrow phone
    await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    const narrow = await evalJs(`
      ({
        width: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        bad: Array.from(document.querySelectorAll("#lookingFor summary, #lookingFor button, #lookingFor select, #lookingFor input"))
          .filter((el) => {
            const box = el.getBoundingClientRect();
            const card = el.closest(".pick-group, #lookingFor").getBoundingClientRect();
            return box.height < 44 || box.width < 44 || box.right > card.right + 0.5 || el.scrollWidth > el.clientWidth + 1;
          })
          .map((el) => el.id || el.dataset.key || el.tagName),
      })
    `);
    if (narrow.width !== 360 || narrow.scrollWidth > 360 || narrow.bad.length) {
      throw new Error("Picker does not fit a 360px screen: " + JSON.stringify(narrow));
    }
    if (process.env.SCREENSHOT_DIR) {
      for (const name of ["open", "folded"]) {
        if (name === "folded") await openPicker(); // toggles it shut
        const { data } = await send("Page.captureScreenshot", { captureBeyondViewport: true });
        fs.writeFileSync(path.join(process.env.SCREENSHOT_DIR, `picker-phone-${name}.png`), Buffer.from(data, "base64"));
      }
      await openPicker();
    }
    await send("Emulation.clearDeviceMetricsOverride");

    await evalJs(`
      document.getElementById("wantMinBoost").focus();
      document.getElementById("clearPicksBtn").click();
    `);
    await expectPicker("clear", { count: "3", kept: "", pressed: [], limits: ["0", "0", ""] });
    if ((await pickerState()).post.includes("WTB")) throw new Error("Clear left a WTB section in the post");

    await stubAnalytics();
    // Without module icons to compare against, the Dark Decoy Drone badge scans as "Unknown"
    await evalJs(`
      (async () => {
        const src = document.querySelector('script[type="module"]').textContent.match(/scanner\\.js\\?v=\\d+/)[0];
        (await (await import("./" + src)).loadQsTemplates()).length = 0;
        document.getElementById("scanBtn").click();
      })()
    `);
    await waitForScan();
    await expectTracked("unrecognised QS scan", [
      ["scan_started", { source: "picker", installed: false }],
      ["scan_outcome", { result: "artifacts_found", screen: "storage", screenshot_count: 1, unknown_qs: 1 }],
    ]);
    await clickPick("Light:CerbDrone");
    await evalJs('document.getElementById("style").value = "scannable"; document.getElementById("copyBtn").click()');
    await sleep(100);
    const [copyEvent] = await takeTracked();
    if (copyEvent?.[0] !== "discord_post_copied" || copyEvent[1].looking_for !== true) {
      throw new Error("Copying with picks was tracked wrongly: " + JSON.stringify(copyEvent));
    }

    await expectPicker("unrecognised QS", {
      count: "2",
      kept: "Keeping 1 artifact you are looking for out of this post. " +
        "Kept because the QS boost was unrecognised: 1× Lvl 11 Drone (Dark).",
    });
    if ((await pickerState()).post.includes("nrecognised")) throw new Error("The unrecognised note leaked into the post");
    await evalJs('document.getElementById("clearPicksBtn").click()');
    await reload();
    await expectPicker("reload after clear", { pressed: [], limits: ["0", "0", ""] });

    for (const [stored, pressed] of [
      ["{not json", []],
      ["null", []],
      ['{"types":["Gone","Miner"],"boosts":["Dark:Gone","Light:Laser"],"minLevel":99}', ["Miner", "Light:Laser"]],
    ]) {
      await evalJs(`localStorage.setItem("hs_looking_for", ${JSON.stringify(stored)})`);
      await reload();
      const actual = (await pickerState()).pressed.sort();
      if (JSON.stringify(actual) !== JSON.stringify(pressed.sort())) {
        throw new Error(`Stored picks ${stored} gave ${JSON.stringify(actual)}`);
      }
    }

    // If the boost list fails to load, saved boost picks are kept and the page says they are not applied
    await evalJs(`localStorage.setItem("hs_looking_for", '{"boosts":["Dark:DecoyDrone"]}')`);
    const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `{
        const realFetch = window.fetch;
        window.fetch = (url, ...rest) => String(url).includes("qs_icons/manifest.json")
          ? Promise.resolve(new Response("", { status: 500 })) : realFetch(url, ...rest);
      }`,
    });
    await reload(6);
    const { root: failRoot } = await send("DOM.getDocument");
    const { nodeId: failInput } = await send("DOM.querySelector", { nodeId: failRoot.nodeId, selector: "#fileInput" });
    await send("DOM.setFileInputFiles", {
      nodeId: failInput,
      files: [path.join(PROJECT_ROOT, "tests", "fixtures", "timed-artifact-cards.png")],
    });
    await sleep(300);
    await evalJs('document.getElementById("scanBtn").click()');
    await waitForScan();
    await openPicker();
    if (!await evalJs('document.getElementById("pickError").checkVisibility()')) {
      throw new Error("The picker does not show that the boost list failed to load");
    }
    await clickPick("Shield");
    await expectPicker("boost list failure", {
      count: "1",
      kept: "Keeping 2 artifacts you are looking for out of this post. " +
        "Your QS boost picks could not be loaded, so this post ignores them. Scan again to retry.",
    });
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await reload();
    await expectPicker("boost list recovery", { pressed: ["Shield", "Dark:DecoyDrone"] });

    // A failed OCR download reports an error, and the next scan tries again without a page reload.
    // This is a real failure: Tesseract is pointed at language data that does not exist.
    await stubAnalytics();
    const { root: ocrRoot } = await send("DOM.getDocument");
    const { nodeId: ocrInput } = await send("DOM.querySelector", { nodeId: ocrRoot.nodeId, selector: "#fileInput" });
    await send("DOM.setFileInputFiles", {
      nodeId: ocrInput,
      files: [path.join(PROJECT_ROOT, "tests", "fixtures", "timed-artifact-cards.png")],
    });
    await sleep(300);
    await evalJs(`
      const { createWorker } = Tesseract;
      window.Tesseract = { createWorker: (langs, oem, options) => createWorker(langs, oem, {
        ...options, langPath: location.origin + "/missing", cacheMethod: "none",
      }) };
      document.getElementById("scanBtn").click();
    `);
    const ocrError = await waitForScan().then(() => "", (err) => err.message);
    if (!ocrError.includes("Scan failed: The OCR engine did not load.")) {
      throw new Error("A failed OCR download was not reported: " + ocrError);
    }
    // Without the script at all, as when its own download failed, the retry fetches it again
    await evalJs('window.Tesseract = undefined; document.getElementById("scanBtn").click()');
    await waitForScan();
    await expectTracked("OCR failure and retry", [
      ["scan_started", { source: "picker", installed: false }],
      ["scan_outcome", { result: "error", error_stage: "ocr_load", screenshot_count: 1 }],
      ["scan_started", { source: "picker", installed: false }],
      ["scan_outcome", { result: "artifacts_found", screen: "storage", screenshot_count: 1, unknown_qs: 0 }],
    ]);

    // Shares arrive through a redirect, so record analytics from the start of each page load
    const { identifier: shareStub } = await send("Page.addScriptToEvaluateOnNewDocument", { source: analyticsStub });
    const openShare = async (query, status) => {
      await evalJs(`window.beforeReload = true; location.href = "./?${query}"; undefined`);
      for (let i = 0; i < 80; i++) {
        await sleep(250);
        const ready = await evalJs(`!window.beforeReload && document.readyState === "complete" &&
          document.getElementById("thumbs").childElementCount + ":" + location.search`).catch(() => false);
        if (ready === status) return;
      }
      throw new Error("The shared page did not load: " + query);
    };
    await openShare("share_error=no_images", "0:");
    await expectTracked("failed share", [["share_failed", { reason: "no_images" }]]);
    const sharedBatch = await evalJs(`
      (async () => {
        const png = await (await fetch("data:image/png;base64,${storagePng}")).blob();
        const body = new FormData();
        body.append("screenshots", new File([png], "shared.png", { type: "image/png" }));
        const resp = await fetch("./share-target", { method: "POST", body });
        return new URL(resp.url).search.slice(1);
      })()
    `);
    await openShare(sharedBatch, "1:");
    await evalJs('document.getElementById("scanBtn").click()');
    await waitForScan();
    await expectTracked("shared scan", [
      ["scan_started", { source: "share", installed: false }],
      ["scan_outcome", { result: "artifacts_found", screen: "storage", screenshot_count: 1, unknown_qs: 0 }],
    ]);
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: shareStub });

    // Everything the picker loads is precached for offline use. Run the worker's own precache step into
    // an empty cache, because its fetch handler has already cached whatever this page loaded.
    const uncached = await evalJs(`
      (async () => {
        const cache = await caches.open("precache-test");
        const urls = performance.getEntriesByType("resource").map((e) => e.name)
          .filter((u) => u.startsWith(location.origin) && /(scanner|dedupe)\\.js|qs_icons/.test(u));
        const sw = await (await fetch("./sw.js")).text();
        await new Function("self", "caches", sw + "; return cacheShell();")(
          { addEventListener() {} }, { open: async () => cache });
        const missing = document.querySelector('script[type="module"]').textContent.match(/(scanner|dedupe)\\.js\\?v=\\d+/g)
          .filter((src) => !sw.includes(src)).map((src) => "sw.js entry for " + src);
        for (const url of urls) if (!(await cache.match(url))) missing.push(url);
        await caches.delete("precache-test");
        return urls.length >= 15 ? missing : ["only saw " + urls.join(", ")];
      })()
    `);
    if (uncached.length) throw new Error("Not available offline: " + uncached.join(", "));

    // Artifacts being researched are in use, so the full Research Station screen lists nothing. Cropped to
    // its cards, the same screenshot covers eight different QS badges.
    const researchPath = path.join(PROJECT_ROOT, "samples", "23306_research_station.png");
    if (fs.existsSync(researchPath)) {
      const scanResearch = async (name, top, height) => {
        await evalJs(`
          (async () => {
            document.getElementById("clearBtn").click();
            const png = await (await fetch("data:image/png;base64,${fs.readFileSync(researchPath).toString("base64")}")).blob();
            const bitmap = await createImageBitmap(png);
            const canvas = document.createElement("canvas");
            canvas.width = bitmap.width;
            canvas.height = ${height} || bitmap.height;
            canvas.getContext("2d").drawImage(bitmap, 0, -${top});
            const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
            const upload = new DataTransfer();
            upload.items.add(new File([blob], "${name}", { type: "image/png" }));
            const fileInput = document.getElementById("fileInput");
            fileInput.files = upload.files;
            fileInput.dispatchEvent(new Event("change"));
            document.getElementById("scanBtn").click();
          })()
        `);
        let status = "";
        for (let i = 0; i < 80; i++) {
          status = await evalJs('document.getElementById("status").textContent');
          if (/^(Done|Scan failed)/.test(status)) break;
          await sleep(250);
        }
        return evalJs(`({
          status: document.getElementById("status").textContent,
          warnings: document.getElementById("scanWarnings").textContent.trim(),
          rows: Array.from(document.querySelectorAll(".planet-card tbody tr"), tr =>
            Array.from(tr.querySelectorAll("td"), td => td.textContent.trim())),
        })`);
      };
      const full = await scanResearch("research-full.png", 0, 0);
      if (!full.status.startsWith("Done") || full.rows.length ||
          full.warnings !== "research-full.png: No artifacts detected in this screenshot.") {
        throw new Error("The Research Station screen should list no artifacts: " + JSON.stringify(full));
      }
      const cards = await scanResearch("research-cards.png", 545, 765);
      const expectedCards = [
        ["Miner", "Lvl 11", "+358%", "Dark QS: Hydro Rocket"],
        ["Drone", "Lvl 11", "+358%", "Light QS: Decoy Drone"],
        ["Shield", "Lvl 11", "+358%", "Dark QS: Omega Shield"],
        ["Weapon", "Lvl 11", "+258%", "Light QS: Rocket Launcher"],
        ["Shield", "Lvl 11", "+258%", "Dark QS: Mirror Shield"],
        ["Combat", "Lvl 11", "+358%", "Dark QS: Delta Rocket"],
        ["Miner", "Lvl 11", "+358%", "Light QS: Crunch"],
        ["Weapon", "Lvl 11", "+258%", "Light QS: Laser"],
      ];
      if (JSON.stringify(cards.rows) !== JSON.stringify(expectedCards)) {
        throw new Error("Research Station badges were misread: " + JSON.stringify(cards));
      }
    }

    await checkHeadersAndUncertainty(evalJs);
    await checkPlanetNames(evalJs);
    await checkScrollbars(evalJs);
    await checkMergeOption(evalJs, send);
    await checkScrolledStorage(evalJs);
    console.log("\nALL SCANNER E2E ASSERTIONS PASSED!");

    ws.close();
  } finally {
    chrome.kill();
    await sleep(300);
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (err) {
      // Chrome can hold its profile a little longer; that must not hide or change the test result
      console.warn(`Could not remove ${userDataDir}: ${err.message}`);
    }
  }
}

// Without await, Node exits with 0 if Chrome dies mid-test and its replies never arrive.
await run().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
