/**
 * End-to-end headless Chrome test for the static GitHub Pages app (docs/).
 * Usage: node tests/test_static_browser.mjs [base_url]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

async function run() {
  try {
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
          Array.from(tr.querySelectorAll("td")).map(td => td.textContent.trim())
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
    const expectedBrightFaded = [["Shield", 11, 358], ["Drone", 11, 358]];
    if (brightFadedRows.length !== expectedBrightFaded.length || brightFadedRows.some((row, i) => {
      const [type, polarity, tech, level, boost] = row;
      const [wantType, wantLevel, wantBoost] = expectedBrightFaded[i];
      return type !== wantType || level !== wantLevel || boost !== wantBoost || polarity === "Dark";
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

    // Players can give a planet any name, so paint some over a real one. A blank line must not give a name.
    const arrakisPng = fs.readFileSync(path.join(PROJECT_ROOT, "samples", "23304_arrakis_1.png")).toString("base64");
    const planetNames = ["Homeworld", "luna", "Base 42", "Arrakis 1", "X-17/b", "The Great Hydrogen Farm", ""];
    const paintedPlanets = await evalJs(`
      (async () => {
        const { loadQsTemplates, scanScreenshotFile } = await import("./scanner.js?planet");
        const templates = await loadQsTemplates();
        const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64,${arrakisPng}")).blob());
        const planets = [];
        for (const name of ${JSON.stringify(planetNames)}) {
          const canvas = document.createElement("canvas");
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(bitmap, 0, 0);
          ctx.drawImage(bitmap, 180, 310, 504, 14, 180, 324, 504, 48); // panel background over the old name
          ctx.fillStyle = "rgb(98, 143, 163)";
          ctx.font = "30px Arial";
          ctx.textAlign = "center";
          ctx.fillText(name, 432, 359);
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
          const file = new File([blob], "planet.png", { type: "image/png" });
          planets.push((await scanScreenshotFile(file, templates, { includeDebug: false })).planet);
        }
        return planets;
      })()
    `);
    if (JSON.stringify(paintedPlanets) !== JSON.stringify(planetNames.map((name) => name || null))) {
      throw new Error(`Wrong painted planet names: ${JSON.stringify(paintedPlanets)}`);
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
          .filter((u) => u.startsWith(location.origin) && /scanner\\.js|qs_icons/.test(u));
        const sw = await (await fetch("./sw.js")).text();
        await new Function("self", "caches", sw + "; return cacheShell();")(
          { addEventListener() {} }, { open: async () => cache });
        const missing = sw.includes(document.querySelector('script[type="module"]').textContent.match(/scanner\\.js\\?v=\\d+/)[0])
          ? [] : ["sw.js scanner version"];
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
