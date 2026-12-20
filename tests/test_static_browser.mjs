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
const SAMPLES = [
  path.join(PROJECT_ROOT, "samples", "23305_arrakis.png"),
  path.join(PROJECT_ROOT, "samples", "23304_arrakis_1.png"),
  path.join(PROJECT_ROOT, "samples", "23303_gauss_1.png"),
  path.join(PROJECT_ROOT, "samples", "23309_storage_station.png"),
  path.join(PROJECT_ROOT, "samples", "23311_storage_scrolled.png"),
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

    // Verify PWA manifest, icons, and active Service Worker registration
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
        const reg = await navigator.serviceWorker.ready;
        return {
          name: manifest.short_name,
          shareAction: manifest.share_target.action,
          swActive: Boolean(reg && reg.active),
        };
      })()
    `);
    if (!pwaCheck || !pwaCheck.swActive) {
      throw new Error("PWA Service Worker failed to activate: " + JSON.stringify(pwaCheck));
    }
    console.log("PWA CHECK OK:", JSON.stringify(pwaCheck));

    // Attach the 3 real Android screenshots to #fileInput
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
    };

    const failures = [];
    for (const [fname, expRows] of Object.entries(expectedByFile)) {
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
    }
    if (failures.length) {
      throw new Error("E2E assertions failed:\n" + failures.join("\n"));
    }
    console.log("\nALL 22/22 E2E ASSERTIONS PASSED!");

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
