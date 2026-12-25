/**
 * Table tests of docs/dedupe.js. They need no browser: node tests/test_dedupe.mjs
 * The browser test runs them too.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DOCS_ROOT = path.resolve(import.meta.dirname, "..", "docs");
const importModule = (name) =>
  import(`data:text/javascript;base64,${fs.readFileSync(path.join(DOCS_ROOT, name)).toString("base64")}`);
const { dedupeScanResults } = await importModule("dedupe.js");
const { aggregateArtifacts, listQsBoosts, splitOffers } = await importModule("scanner.js");

const TONS = { 9: 8, 10: 20, 11: 40 };
const TYPES = { M: "Miner", C: "Combat", D: "Drone", S: "Shield", W: "Weapon", T: "Transport" };

/**
 * Describe artifacts briefly: "M9" is a certain Miner level 9, "M9?" has an uncertain level, "M?" an
 * unread one, "M9!" a misread boost that looks certain, and "." a row that the scanner missed.
 */
function artifacts(text, columns = 1) {
  return text.split(/\s+/).filter(Boolean).flatMap((code, i) => {
    if (code === ".") return [];
    const level = Number(/\d+/.exec(code)?.[0] || 0);
    return [{
      type: TYPES[code[0]],
      level,
      boost_pct: code.includes("!") ? 758 : 258,
      qs_polarity: null,
      qs_tech: null,
      tons: columns === 1 ? TONS[level] || null : undefined,
      uncertain: code.includes("?") ? ["level"] : [],
      row: Math.floor(i / columns),
      ...(columns > 1 ? { col: i % columns } : {}),
    }];
  });
}

let fileCount = 0;
function shot(text, { place = "planet:1a - arrakis", total = null, unit = "tons", columns = 1, hash, scroll = null } = {}) {
  const list = artifacts(text, columns);
  fileCount++;
  return {
    filename: `${fileCount}.png`,
    fileHash: hash || `hash${fileCount}`,
    planet: place || "Unknown",
    locationRead: Boolean(place),
    locationKey: place,
    total: total === null ? null : { used: total, capacity: 200, unit },
    scroll,
    count: list.length,
    artifacts: list,
    hiddenCards: [],
  };
}
const planet = (text, total, options) => shot(text, { total, ...options });
const storage = (text, total, options) => shot(text, { place: "storage-station", unit: "count", columns: 4, total, ...options });
/** Storage with a Carried Artifacts section, which numbers its rows from 0 again. */
const loadedStorage = (text, total, carried) => {
  const result = storage(text, total);
  const extra = artifacts(carried, 4).map((a) => ({ ...a, carried: true }));
  return { ...result, count: result.count + extra.length, artifacts: [...result.artifacts, ...extra] };
};
/** Rows `from` to `to` of a list, with the place that the scrollbar shows, or a wrong one `off` rows down. */
function placed(text, from, to, { off = 0, total } = {}) {
  const rows = text.split(" ");
  return planet(rows.slice(from, to).join(" "), total ?? tonsOf(text), { scroll: { firstRow: from + off, rowCount: rows.length } });
}
function placedStorage(text, from, to, { used = text.split(" ").length } = {}) {
  const rowCount = Math.ceil(text.split(" ").length / 4);
  return storage(slice(text, from * 4, to * 4), used, { scroll: { firstRow: from, rowCount } });
}
const sevenMiners = "M9 M9 M9 M9 M9 M9 M9";
const container = (text) => shot(text, { place: "container", columns: 4 });

function permutations(items) {
  if (items.length < 2) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

const contentOf = (results) => results.flatMap((r) => r.artifacts)
  .map((a) => `${a.type}${a.level}+${a.boost_pct}`).sort().join(" ");
const countOf = (results) => results.reduce((sum, r) => sum + r.artifacts.length, 0);

const nineMiners = "M9 M9 M9 M9 M9 M9 M9 M9 M9";
const sixMiners = "M9 M9 M9 M9 M9 M9";
const tenMiners = "M9 M9 M9 M9 M9 M9 M9 M9 M9 M9";
const twelveMiners = `${tenMiners} M9 M9`;
const longList = "M9 C9 D9 S9 W9 M10 C10 D10 S10 W10 M11 C11";
const slice = (text, from, to) => text.split(" ").slice(from, to).join(" ");
const tonsOf = (text) => artifacts(text).reduce((sum, a) => sum + a.tons, 0);
const storedRows = ["M9 C9 D9 S9", "W10 M10 C10 D10", "S11 W11 M11 C11", "D11 S9 W9 M9"];
const storedList = storedRows.join(" ");

const mixedList = "M9 C9 D9 S9 M10 C10 D10 S10 W10 W9 S9 C9 D11 D11 M11 W11";

// [name, screenshots, expected count, expected warnings (a pattern each, in any order), all artifacts]
const CASES = [
  ["one screenshot of nine identical Miners", [planet(nineMiners, 72)], 9, []],
  ["one incomplete screenshot", [planet(sixMiners, 72)], 6, []],
  ["nine identical Miners seen as 6 + 6", [planet(sixMiners, 72), planet(sixMiners, 72)], 9, []],
  ["the same complete screen three times", [1, 2, 3].map(() => planet("M9 C9 S10", 36)), 3, []],
  ["the same incomplete screen three times", [1, 2, 3].map(() => planet(slice(longList, 0, 6), tonsOf(longList))), 6, [/160 tons may be missing/]],
  ["Arrakis and Arrakis I", [planet("M9 M9 M9", 24), planet("M9 M9 M9", 24, { place: "planet:1a - arrakis i" })], 6, []],
  ["two planets with equal unread names", [planet("M9 C9", 16, { place: null }), planet("M9 C9", 16, { place: null })], 4, [/may repeat/]],
  ["unread name, same rows as a known planet", [planet("M9 C9 D9", 24, { place: null }), planet("M9 C9 D9", 24)], 6, [/could not be read.*may repeat/]],
  ["unread name, overlapping a known planet", [planet("C9 D9 S9 W9", 40, { place: null }), planet("M9 C9 D9 S9", 40)], 8, [/may repeat/]],
  ["unread name, twice the rows of a known planet", [1, 2].map(() => planet("M9 C9 D9", null, { place: null })).concat(planet("M9 C9 D9", 24)), 9, [/may repeat/, /may repeat/]],
  ["unread name, other rows", [planet("M9 C9 D9", 24, { place: null }), planet("S9 W9 M9", 24)], 6, []],
  ["unread name, other total", [planet("M9 C9 D9", 24, { place: null }), planet("M9 C9 D9", 64)], 6, []],
  ["the same file twice", [planet("M9 C9", 16, { hash: "same" }), planet("M9 C9", 16, { hash: "same" })], 2, []],
  ["the same file twice, place unread", [planet("M9 C9", null, { place: null, hash: "same" }), planet("M9 C9", null, { place: null, hash: "same" })], 2, []],
  ["browser without file hashes", [1, 2].map(() => ({ ...planet("M9 C9", null, { place: null }), fileHash: null })), 4, [/may repeat/]],
  ["scrolled planet list", [planet(slice(longList, 0, 8), tonsOf(longList)), planet(slice(longList, 5, 12), tonsOf(longList))], 12, [], longList],
  ["one-row overlap confirmed by the total", [planet("M9 C9 M9", 40), planet("M9 D9 S9", 40)], 5, []],
  ["views that only touch", [planet("M9 C9 M9", 48), planet("M9 D9 S9", 48)], 6, []],
  ["no overlap, with a gap", [planet("M9 C9 D9", 88), planet("S9 W9 T9", 88)], 6, [/40 tons may be missing.*Other cargo/]],
  ["row missed mid-list", [planet("M9 C9 . S9 W9", 60), planet("M9 C9 D9 S9 W9", 60)], 5, [/20 tons may be missing/]],
  ["row missed mid-list, total reached", [planet("M9 C9 . S9 W9", 40), planet("M9 C9 D9 S9 W9", 40)], 5, []],
  ["different rows missed in two views", [planet("M9 . D9 S9 W9", 40), planet("M9 C9 D9 . W9", 40)], 5, []],
  ["identical Miners with one missed", [planet("M9 M9 . M9 M9 M9", 72), planet(sixMiners, 72)], 9, []],
  ["certain misread in a complete list", [planet("M9 C9! D9", 24), planet("M9 C9 D9", 24)], 3, [/read differently/]],
  ["item sold between two shots", [planet("M9 C9 D9 S9", 32), planet("M9 D9 S9", 24)], 4, [/some are older/]],
  ["one sold and one added", [planet("M9 C9 D9 S9", 32), planet("M9 D9 S9 W10", 44)], 5, [/changed/]],
  ["nothing in common after a change", [planet("M9 C9 D9", 24), planet("S10 W10", 40)], 5, [/changed/]],
  ["one chance match after a change", [planet("M9 C9 D9 S9", 32), planet("W10 D9 T11 T11", 108)], 8, [/changed/]],
  ["storage growing from 4/8 to 6/8", [storage("S10 D9 C9 C10", 4), storage("S10 D9 C9 C10 D11 D11", 6)], 6, [/some are older/]],
  ["storage overlap by one row of four", [storage(storedRows.slice(0, 2).join(" "), 12), storage(storedRows.slice(1, 3).join(" "), 12)], 12, []],
  ["identical storage cards, 8 + 8 of 12", [storage("M9 ".repeat(8), 12), storage("M9 ".repeat(8), 12)], 12, []],
  ["storage never overlaps by part of a row", [storage("M9 C9 C9 C9 C9", 10), storage("C9 C9 C9 D9 D9", 10)], 10, []],
  ["uncertain level matched to a certain one", [storage("M9 C9 D9 S9 W11? M? C11?", 8), storage("W11 M11 C11 D11", 8)], 8, []],
  ["storage rows with a gap", [storage(storedRows[0], 16), storage(storedRows[2], 16)], 8, [/8 artifacts may be missing/]],
  ["one artifact missing", [storage("M9 C9 D9", 4), storage("M9 C9 D9", 4)], 3, [/: 1 artifact may be missing/]],
  ["container shown twice", [container(storedList), container(storedList)], 16, []],
  ["container scrolled", [container(storedRows.slice(0, 2).join(" ")), container(storedRows.slice(1, 3).join(" "))], 12, [/no total confirms/]],
  ["container of identical cards", [container("M9 ".repeat(8)), container("M9 ".repeat(8))], 8, [/no total confirms/]],
  ["container after one was taken", [container(storedList), container(storedList.replace("C9 ", ""))], 16, [/no total confirms/]],
  ["storage and container with equal cards", [container("M9 C9 D9 S9"), storage("M9 C9 D9 S9", 4)], 8, []],
  ["carried artifacts next to a full storage", [1, 2].map(() => loadedStorage(storedRows.slice(0, 2).join(" "), 8, "M9 C9 D9")), 11, []],
  ["carried artifacts next to a scrolled storage", [
    loadedStorage(storedRows.slice(0, 2).join(" "), 12, "S9"), loadedStorage(storedRows.slice(1, 3).join(" "), 12, "S9"),
  ], 13, [/\(carried\): .*no total confirms/]],
  ["carried artifact that equals a stored one", [loadedStorage("M9 C9 D9", 3, "M9"), storage("M9 C9 D9", 3)], 4, []],
  ["one total unread", [planet("M9 C9 S10", 36), planet("M9 C9 S10", null)], 3, []],
  ["three scrolled planet views", [[0, 6], [4, 9], [7, 12]].map(([from, to]) => planet(slice(longList, from, to), tonsOf(longList))), 12, [], longList],
  ["three scrolled storage views", [0, 1, 2].map((row) => storage(storedRows.slice(row, row + 2).join(" "), 16)), 16, [], storedList],
  ["three scrolled storage views, two adding up to the total", [0, 4, 8].map((from) =>
    storage(slice(mixedList, from, from + 8), 16)), 16, [], mixedList],
  ["three views of twelve identical Miners", [1, 2, 3].map(() => planet(sixMiners, 96)), 12, []],
  ["the same view twice, not stretched to the total", [1, 2].map(() => planet("M9 C9 C9 M9 C9 M9", 88)), 6, [/40 tons may be missing/]],
  ["a repeat among scrolled views", [[0, 8], [0, 8], [5, 12]].map(([from, to]) => planet(slice(longList, from, to), tonsOf(longList))), 12, [], longList],
  ["three views of identical Miners, unsure", [1, 2, 3].map(() => planet(sixMiners, 120)), 6, [/more than one way/, /72 tons may be missing/]],
  ["clear overlap, and other cargo makes up the sum", [planet("C9 T9 S9 D9 W9 M9", 128), planet("T9 S9 D9 W9 M9 S11", 128)], 7, [/40 tons may be missing/]],
  ["clear overlap, and a chance match gives the total", [planet("D9 M9 C9 T9 S9 W9", 88), planet("C9 T9 S9 W9 T9 D9", 88)], 8,
    [/more than one way/, /24 tons may be missing/]],
  ["two rows overlap, or the views only touch", [planet("D9 M9 C9 T9", 64), planet("C9 T9 S9 W9", 64)], 8, [/more than one way/]],
  // Views whose scrollbars show where they are.
  ["placed: identical Miners overlap", [placed(tenMiners, 0, 6), placed(tenMiners, 4, 10)], 10, []],
  ["placed: identical Miners, views that only touch", [placed(tenMiners, 0, 5), placed(tenMiners, 5, 10)], 10, []],
  ["placed: identical Miners, the same partial view twice", [placed(tenMiners, 2, 7), placed(tenMiners, 2, 7)], 5,
    [/40 tons may be missing.*read in rows 1, 2, 8, 9, 10 of the list/]],
  ["placed: identical Miners, rows between the views unseen", [placed(tenMiners, 0, 4), placed(tenMiners, 5, 10)], 9,
    [/8 tons may be missing.*read in row 5 of the list/]],
  ["placed: a chain of identical Miners", [placed(tenMiners, 0, 4), placed(tenMiners, 3, 7), placed(tenMiners, 6, 10)], 10, []],
  ["placed: a chain with a repeat", [[0, 4], [3, 7], [3, 7], [6, 10]].map(([from, to]) => placed(tenMiners, from, to)), 10, []],
  ["placed: a chain that ends unseen", [[1, 4], [2, 6], [3, 7]].map(([from, to]) => placed(tenMiners, from, to)), 6,
    [/32 tons may be missing.*rows 1, 8, 9, 10 /]],
  ["placed: total unread", [placed(tenMiners, 0, 6), { ...placed(tenMiners, 4, 10), total: null }], 10, []],
  ["placed: no total, rows unseen", [placed(sevenMiners, 0, 3), placed(sevenMiners, 2, 5)].map((view) => ({ ...view, total: null })), 5,
    [/no total confirms.*in rows 6, 7 of the list/]],
  ["placed: no total, one view holds everything read", [placed(sevenMiners, 0, 5), placed(sevenMiners, 2, 5)]
    .map((view) => ({ ...view, total: null })), 5, []],
  ["placed: rows missed in both views", [
    planet("M9 M9 . M9 M9 M9", 80, { scroll: { firstRow: 0, rowCount: 10 } }),
    planet("M9 . M9 M9 M9 M9", 80, { scroll: { firstRow: 4, rowCount: 10 } })], 9, [/8 tons may be missing.*in row 3 /]],
  ["placed: identical storage cards", [placedStorage(twelveMiners, 0, 2), placedStorage(twelveMiners, 1, 3)], 12, []],
  ["placed: storage with room left", [1, 2].map(() => placedStorage(twelveMiners, 1, 2, { used: 8 })), 4, [/4 artifacts.*in row 1 of/]],
  ["placed: one artifact replaced", [placed("M9 C9 D9 S9 W9 M9", 0, 4), placed("M9 C9 W9 S9 W9 M9", 1, 6)], 6, [/read differently/]],
  ["placed: lists of different lengths", [placed(sixMiners, 0, 4), placed(tenMiners, 6, 10, { total: 48 })], 6, [/do not agree/]],
  ["placed: carried artifacts keep their own place", [0, 1].map((firstRow) =>
    ({ ...loadedStorage(storedRows.slice(firstRow, firstRow + 2).join(" "), 12, "S9"), scroll: { firstRow, rowCount: 3 } })), 13, [/carried.*no total/]],
  // A place that is one row off shows in the artifacts, or in the total.
  ["placed: one row off among different artifacts", [placed(longList, 0, 8), placed(longList, 5, 11, { off: 1 })], 11, [/do not agree/, /may be missing/]],
  ["placed: one row off among identical artifacts", [placed(nineMiners, 0, 6), placed(nineMiners + " M9", 3, 9, { off: 1, total: 72 }),
  ].map((view) => ({ ...view, scroll: { ...view.scroll, rowCount: 10 } })), 9, [/do not agree/]],
  ["one view without a scrollbar", [placed(longList, 0, 8), { ...placed(longList, 5, 12), scroll: null }], 12, [], longList],
  ["one view without a scrollbar, identical Miners unsure", [placed(tenMiners, 0, 6), { ...placed(tenMiners, 2, 5), scroll: null }], 6,
    [/more than one way/, /32 tons may be missing/]],
  ["two placed views and one without a scrollbar", [placed(longList, 0, 5), placed(longList, 5, 9), { ...placed(longList, 7, 12), scroll: null }], 12, [], longList],
  ["empty screenshot", [planet("", 40), planet("T11", 40)], 1, []],
];

/** Check every case in every upload order. Returns a list of failures. */
export function checkDedupe() {
  const failures = [];
  const fail = (name, message) => failures.push(`${name}: ${message}`);

  for (const [name, shots, expectedCount, expectedWarnings, expectedList] of CASES) {
    let first = null;
    for (const order of permutations(shots)) {
      const before = JSON.stringify(order);
      const { results, merges, warnings } = dedupeScanResults(order);
      const count = countOf(results);
      if (count !== expectedCount) fail(name, `expected ${expectedCount} artifacts, got ${count}`);
      if (warnings.length !== expectedWarnings.length || !expectedWarnings.every((re) => warnings.some((w) => re.test(w)))) {
        fail(name, `unexpected warnings ${JSON.stringify(warnings)}`);
      }
      if (expectedList && contentOf(results) !== contentOf([planet(expectedList)])) fail(name, `wrong artifacts ${contentOf(results)}`);
      const outcome = contentOf(results) + warnings.join();
      first ??= outcome;
      if (outcome !== first) fail(name, "depends on the upload order");
      checkInvariants(name, order, before, { results, merges }, fail);
    }
  }

  // A merged artifact keeps the certain reading, wherever it was.
  const [clipped, whole] = [storage("M9 C9 D9 S9 W11? M? C11?", 8), storage("W11 M11 C11 D11", 8)];
  const { results } = dedupeScanResults([clipped, whole]);
  const levels = results.flatMap((r) => r.artifacts).filter((a) => !a.level || a.uncertain.length);
  if (levels.length) fail("certain readings win", JSON.stringify(levels));

  // Cards that show only their pill are places where something was not read, not rows that were missed.
  const hidden = { ...storage("M9 C9 D9 S9", 8), hiddenCards: [0, 1, 2, 3].map((col) => ({ boost_pct: 258, row: 1, col })) };
  const count = countOf(dedupeScanResults([hidden, storage("M9 C9 D9 S9 W9 M9 C9 D9", 8)]).results);
  if (count !== 8) fail("hidden cards", `expected 8 artifacts, got ${count}`);

  checkHeldBackBadges(fail);
  checkRandomScrolls(fail);
  return failures;
}

/** Artifacts that splitOffers() holds back, because their QS badge was misread, stay held back. */
function checkHeldBackBadges(fail) {
  const boosts = listQsBoosts(JSON.parse(fs.readFileSync(path.join(DOCS_ROOT, "qs_icons", "manifest.json"))).modules);
  const picks = { boosts: boosts.filter((b) => b.key === "Dark:Laser") };
  const unread = { qs_polarity: "Dark", qs_tech: "Unknown", uncertain: ["qs"] };
  const misread = { qs_polarity: "Dark", qs_tech: "Battery", uncertain: ["qs"] };
  const wanted = { qs_polarity: "Dark", qs_tech: "Laser" };
  const other = { qs_polarity: "Dark", qs_tech: "Rocket Launcher" };
  // [name, badge in each view, held back, of those not recognised]. The badge is on the Weapon of "M9 W9 S9".
  const cases = [
    ["unread twice", [unread, unread], 1, 1],
    ["unread and not seen", [unread, {}], 1, 1],
    ["misread and not seen", [misread, {}], 1, 1],
    ["unread and misread", [unread, misread], 1, 1],
    ["unread, then read as wanted", [unread, wanted], 1, 0],
    ["misread, then read as another", [misread, other], 0, 0],
  ];
  const sum = (items) => items.reduce((total, item) => total + item.qty, 0);
  for (const [name, badges, held, unrecognised] of cases) {
    const views = badges.map((badge) => {
      const view = planet("M9 W9 S9", 24);
      Object.assign(view.artifacts[1], badge);
      return view;
    });
    for (const order of permutations(views)) {
      const { results, warnings } = dedupeScanResults(order);
      const split = splitOffers(aggregateArtifacts(results), picks, boosts);
      const actual = [sum(split.offered), sum(split.kept), sum(split.unrecognised), warnings.length];
      const expected = [3 - held, held, unrecognised, 0];
      if (String(actual) !== String(expected)) {
        fail(`QS badge ${name}`, `expected offered, kept, unrecognised, warnings ${expected}, got ${actual}`);
      }
    }
  }
}

function checkInvariants(name, shots, before, { results, merges }, fail) {
  if (JSON.stringify(shots) !== before) fail(name, "changed its input");
  if (countOf(shots) !== countOf(results) + merges.length) fail(name, "lost or invented artifacts");
  if (results.some((r) => r.count !== r.artifacts.length)) fail(name, "has a wrong count");
  if (countOf(results) < Math.max(...shots.map((s) => s.artifacts.length))) fail(name, "lost rows of a single screenshot");
  const merged = new Set(merges.map((m) => `${m.result}:${m.artifact}`));
  if (merged.size !== merges.length) fail(name, "merged an artifact twice");
  for (const m of merges) {
    if (merged.has(`${m.into}:${m.intoArtifact}`)) fail(name, "merged into an artifact that is gone");
    if (shots[m.result].locationKey !== shots[m.into].locationKey) fail(name, "merged across places");
    const pair = `${m.result}>${m.into}>${m.intoArtifact}`;
    if (merged.has(pair)) fail(name, "merged two rows of one screenshot into one");
    merged.add(pair);
  }
}

/** Two overlapping views of random lists that together show everything must add up, and any doubt must be shown. */
function checkRandomScrolls(fail) {
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const codes = ["M9", "C9", "D9", "S10", "W10", "M11", "C11", "D11"];
  for (let round = 0; round < 400; round++) {
    const variety = 1 + random(codes.length);
    const isStorage = round % 2 === 1;
    const length = isStorage ? 4 * (3 + random(3)) : 7 + random(6);
    const items = Array.from({ length }, () => codes[random(variety)]);
    const view = isStorage ? 4 * Math.ceil(length / 4 / 2 + 0.5) : Math.ceil(length / 2) + 1;
    const text = [items.slice(0, view), items.slice(length - view)].map((part) => part.join(" "));
    const shots = text.map((part) => (isStorage ? storage(part, length) : planet(part, tonsOf(items.join(" ")))));
    for (const order of permutations(shots)) {
      const before = JSON.stringify(order);
      const outcome = dedupeScanResults(order);
      const name = `random list ${items.join(" ")}`;
      const { unit, used } = shots[0].total;
      const amount = outcome.results.flatMap((r) => r.artifacts).reduce((sum, a) => sum + (unit === "tons" ? a.tons : 1), 0);
      if (amount !== used) fail(name, `adds up to ${amount} of ${used}`);
      // Two overlaps can both reach the total. A wrong guess is acceptable only with a warning.
      const isRight = contentOf(outcome.results) === contentOf([planet(items.join(" "))]);
      if (!isRight && !outcome.warnings.length) fail(name, `silently wrong artifacts ${contentOf(outcome.results)}`);
      checkInvariants(name, order, before, outcome, fail);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const failures = checkDedupe();
  console.log(failures.length ? failures.join("\n") : `ALL ${CASES.length} DEDUPE CASES PASSED!`);
  process.exitCode = failures.length ? 1 : 0;
}
