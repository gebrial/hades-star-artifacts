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
// The older Android samples are optional local files. The checked-in fixtures are required.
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

const PORT = 9234;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hs-cdp-"));

const chrome = spawn(
  chromeExe,
  [
    "--headless=new",
    "--disable-gpu",
    `--remote-debugging-port=${PORT}`,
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
  for (let i = 0; i < 40; i++) {
    try {
      const resp = await fetch(`http://127.0.0.1:${PORT}/json/list`);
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
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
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
    const transportRows = Array.from({ length: 2 }, () => ["Transport", "Lvl 11", "+358%", "\u2014"]);
    const desktopStorageRows = ["Combat", "Combat", "Weapon", "Weapon", "Combat", "Weapon", "Combat", "Miner"]
      .map((type) => [type, "Lvl 11", "+358%", "\u2014"]);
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
    const visibleWarning = await evalJs(`
      (() => {
        const warning = document.querySelector("#scanWarnings .status.error");
        return warning?.checkVisibility() &&
          warning.textContent === "blank.png: No artifacts detected in this screenshot.";
      })()
    `);
    if (!visibleWarning) throw new Error("Expected a visible warning for the blank screenshot");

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
    console.log("\nALL SCANNER E2E ASSERTIONS PASSED!");

    ws.close();
  } finally {
    chrome.kill();
    await sleep(300);
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
