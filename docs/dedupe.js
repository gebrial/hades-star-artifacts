/**
 * Merge artifacts that appear in more than one screenshot of the same place.
 *
 * Players own many identical artifacts, so equal rows never prove a repeat on their own. The evidence
 * is a shared location key, the total in the header, and where the rows are: their place in the whole list
 * when the scrollbar shows it, or else their order and grid position.
 * This module has no DOM or OCR code and never changes the scan results it is given.
 */

const CARD_COLUMNS = 4;
const ALIKE_FIELDS = {
  type: ["type"],
  level: ["level"],
  boost: ["boost_pct"],
  qs: ["qs_polarity", "qs_tech"],
};
// What to copy when the other screenshot has the better reading of a field.
const COPIED_FIELDS = {
  type: ["type"],
  level: ["level", "tons"],
  boost: ["boost_pct"],
  qs: ["qs_polarity", "qs_tech", "qs_match_score"],
};

const isUncertain = (artifact, field) => (artifact.uncertain || []).includes(field);
const isSame = (a, b, field) => ALIKE_FIELDS[field].every((key) => (a[key] ?? null) === (b[key] ?? null));
const kindOf = (artifact) => JSON.stringify(Object.values(ALIKE_FIELDS).flat().map((key) => artifact[key] ?? null));

/** Could these be two readings of one artifact? Only fields read with certainty can rule it out. */
function isCompatible(a, b) {
  return Object.keys(ALIKE_FIELDS).every((field) =>
    isSame(a, b, field) || isUncertain(a, field) || isUncertain(b, field));
}

/** Combine two readings of one artifact, preferring the certain one for each field. */
function mergeReadings(a, b) {
  const merged = { ...a, uncertain: [...(a.uncertain || [])] };
  for (const [field, keys] of Object.entries(COPIED_FIELDS)) {
    let isBetter = isUncertain(a, field) && (!isUncertain(b, field) || (!a[keys[0]] && Boolean(b[keys[0]])));
    // A QS badge that could not be identified is still there, so a reading without one never replaces it.
    // The trade post holds such artifacts back, and must not offer them as plain ones.
    if (field === "qs" && !a.qs_polarity !== !b.qs_polarity) isBetter = !a.qs_polarity;
    if (!isBetter) continue;
    for (const key of keys) if (key in b) merged[key] = b[key];
    merged.uncertain = merged.uncertain.filter((name) => name !== field);
    if (isUncertain(b, field)) merged.uncertain.push(field);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// A list holds the artifacts of one place, seen so far, by slot. Shipments use one slot per row and
// stored cards four. `refs` says where each artifact was seen. The first of them keeps it.
// ---------------------------------------------------------------------------

/** Rows count from the first visible one, or from `firstRow`, the place of that one in the whole list. */
function createList({ result, index, items }, firstRow = 0) {
  const columns = items.some(({ artifact }) => artifact.col !== undefined) ? CARD_COLUMNS : 1;
  const list = { columns, slots: new Map(), hidden: new Set(), rows: new Set() };
  const slotOf = (item, i) => (firstRow + (item.row ?? i)) * columns + (item.col ?? 0);
  items.forEach(({ artifact, i }) => {
    let slot = slotOf(artifact, i);
    // Two rows with one number would overwrite each other. A fraction keeps both, and never aligns.
    while (list.slots.has(slot)) slot += 1 / 64;
    list.slots.set(slot, { artifact, refs: [{ result: index, artifact: i }] });
  });
  for (const card of result.hiddenCards || []) list.hidden.add(slotOf(card, 0));
  const seen = [...list.slots.keys(), ...list.hidden].map((slot) => Math.floor(slot / columns));
  for (let row = Math.min(...seen); row <= Math.max(...seen); row++) list.rows.add(row);
  return list;
}

function sizeOf(list, unit) {
  return [...list.slots.values()].reduce((sum, { artifact }) => sum + weigh(artifact, unit), 0);
}

function weigh(artifact, unit) {
  return unit === "tons" ? artifact.tons || 0 : 1;
}

/** Compare two lists with `other` moved down by `offset` rows. */
function compareAt(list, other, offset, unit) {
  const pairs = [];
  let missed = 0;
  let size = sizeOf(list, unit) + sizeOf(other, unit);
  let conflictSize = 0;
  let conflicts = 0;
  let sameFields = 0;
  const shift = offset * list.columns;
  const isMissedBy = (target, slot) => target.rows.has(Math.floor(slot / list.columns)) && !target.hidden.has(slot);

  for (const [slot, { artifact: b }] of other.slots) {
    const a = list.slots.get(slot + shift)?.artifact;
    if (!a) {
      if (isMissedBy(list, slot + shift)) missed++;
      continue;
    }
    const isMatch = isCompatible(a, b);
    pairs.push([slot + shift, slot, isMatch]);
    if (isMatch) {
      const merged = mergeReadings(a, b);
      size += weigh(merged, unit) - weigh(a, unit) - weigh(b, unit);
      sameFields += Object.keys(ALIKE_FIELDS).filter((field) => isSame(a, b, field)).length;
    } else {
      conflicts++;
      conflictSize += weigh(b, unit);
    }
  }
  for (const slot of list.slots.keys()) {
    if (!other.slots.has(slot - shift) && isMissedBy(other, slot - shift)) missed++;
  }

  const matched = pairs.length - conflicts;
  const matchedKinds = pairs.filter((pair) => pair[2]).map(([slot]) => kindOf(list.slots.get(slot).artifact));
  const isDistinctive = matched >= 3 && new Set(matchedKinds).size >= 2;
  // How likely these rows would match if the two lists had nothing to do with each other.
  const allKinds = [...list.slots.values(), ...other.slots.values()].map(({ artifact }) => kindOf(artifact));
  const chance = matchedKinds.reduce((product, kind) =>
    (product * allKinds.filter((k) => k === kind).length) / allKinds.length, 1);
  return {
    offset, pairs, matched, missed, conflicts, conflictSize, size, sameFields, isDistinctive, chance,
    // Every row of one list is in the other, in an order that is unlikely to repeat by chance.
    isRepeat: isDistinctive && conflicts * 3 <= matched && pairs.length === Math.min(list.slots.size, other.slots.size),
    added: [...other.slots].filter(([slot]) => !pairs.some((pair) => pair[1] === slot))
      .map(([, { artifact }]) => kindOf(artifact)).sort().join(),
  };
}

/**
 * Choose how `other` lines up with `list`, two views of the same contents. In order of trust:
 * the very same view, an overlap that gives exactly the total, a view inside the other one, and then
 * the largest overlap. A much longer overlap beats one that gives the total, because rows may be
 * unseen or the total may count other cargo.
 * With `trustsSum`, two views that add up to the total are taken as separate before the last step,
 * unless they clearly overlap. Nothing may exceed the total.
 */
function alignLists(list, other, total, trustsSum) {
  const unit = total?.unit;
  const limit = total ? total.used : Infinity;
  const offsets = new Set();
  for (const row of list.rows) for (const otherRow of other.rows) offsets.add(row - otherRow);
  const candidates = [...offsets]
    .map((offset) => compareAt(list, other, offset, unit))
    .filter((c) => c.matched > c.missed + c.conflicts && c.size - c.conflictSize <= limit)
    .sort((a, b) =>
      (b.matched - b.missed - b.conflicts) - (a.matched - a.missed - a.conflicts) ||
      b.sameFields - a.sameFields || a.offset - b.offset);
  const clean = candidates.filter((c) => !c.conflicts);
  const apart = { offset: null, pairs: [], matched: 0, conflicts: 0, size: sizeOf(list, unit) + sizeOf(other, unit) };

  const repeat = candidates.find((c) => c.isRepeat);
  if (repeat && !repeat.conflicts && list.slots.size === other.slots.size) return repeat;
  const clear = clean.find((c) => c.isDistinctive);
  const plausible = clean.filter((c) => c.chance <= 0.25);
  const exact = clean.filter((c) => total && c.size === limit);
  if (exact.length) {
    const choice = clear && clear.matched >= exact[0].matched + 3 ? clear : exact[0];
    const rivals = [...exact, ...plausible, ...(repeat ? [repeat] : [])];
    return { ...choice, isAmbiguous: rivals.some((c) => c.added !== choice.added) };
  }
  if (repeat) return repeat;
  if (trustsSum && total && apart.size === limit && !clear) return { ...apart, isAmbiguous: plausible.length > 0 };
  const best = clean[0] || candidates[0];
  if (best) return { ...best, isUnsure: !best.isDistinctive || Boolean(best.conflicts) };
  return apart.size <= limit ? apart : null;
}

/** Add `other` to `list`. Unpaired artifacts keep their relative places, `offset` rows down. */
function joinLists(list, other, { offset, pairs }, keepsConflicts) {
  // Without an overlap the distance between the two views is unknown, so leave a wide gap.
  const rowShift = offset ?? Math.max(...list.rows) - Math.min(...other.rows) + 1000;
  const shift = rowShift * list.columns;
  const pairOf = new Map(pairs.map((pair) => [pair[1], pair]));
  for (const [slot, entry] of other.slots) {
    const [target, , isMatch] = pairOf.get(slot) || [slot + shift, slot, false];
    const existing = list.slots.get(target);
    if (existing && (isMatch || !keepsConflicts)) {
      list.slots.set(target, {
        artifact: isMatch ? mergeReadings(existing.artifact, entry.artifact) : existing.artifact,
        refs: [...existing.refs, ...entry.refs],
      });
    } else {
      let free = target;
      while (list.slots.has(free)) free += 1 / 64;
      list.slots.set(free, entry);
    }
  }
  for (const slot of other.hidden) list.hidden.add(slot + shift);
  for (const row of other.rows) list.rows.add(row + rowShift);
}

/** Longest run of compatible artifacts in the same order, with gaps allowed. */
function alignInOrder(list, other) {
  const a = [...list.slots].sort((x, y) => x[0] - y[0]);
  const b = [...other.slots].sort((x, y) => x[0] - y[0]);
  const length = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  const fits = (i, j) => isCompatible(a[i][1].artifact, b[j][1].artifact);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      length[i][j] = Math.max(length[i + 1][j], length[i][j + 1], fits(i, j) ? length[i + 1][j + 1] + 1 : 0);
    }
  }
  const pairs = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (fits(i, j) && length[i][j] === length[i + 1][j + 1] + 1) pairs.push([a[i++][0], b[j++][0], true]);
    else if (length[i + 1][j] >= length[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

/** Add a list from another moment. Returns whether one of the two contains the other. */
function joinChangedList(list, other) {
  const pairs = alignInOrder(list, other);
  const smaller = Math.min(list.slots.size, other.slots.size);
  const isContained = pairs.length === smaller;
  const isClear = isContained || (pairs.length >= 2 && pairs.length * 2 >= smaller);
  joinLists(list, other, { offset: null, pairs: isClear ? pairs : [] }, true);
  return isContained;
}

/**
 * Put views on their places in the whole list, which their scrollbars show. The same place is the same
 * artifact, and another place another one, even among identical artifacts. Returns null if the readings
 * contradict that: then the list changed between the views, or a reading is wrong.
 */
function joinByPosition(shots, total) {
  const { rowCount } = shots[0].result.scroll;
  if (shots.some(({ result }) => result.scroll.rowCount !== rowCount)) return null;
  const [list, ...rest] = shots.map((shot) => createList(shot, shot.result.scroll.firstRow));
  for (const other of rest) {
    const match = compareAt(list, other, 0, total?.unit);
    if (match.conflicts || (total && match.size > total.used)) return null;
    joinLists(list, other, match, false);
  }
  return list;
}

/**
 * Combine views that show the same total, or none. Returns the list and what was doubtful.
 * In a chain of scrolled views, two of them can add up to the total by chance while a third one links
 * them. So follow the overlaps first, and trust such a sum only if they do not lead to the total.
 * Views whose places are known are one view to begin with, and the others are lined up with that.
 */
function joinSameTotal(shots, total) {
  const placed = shots.filter(({ result }) => result.scroll);
  const isPlaced = placed.length > 1 && joinByPosition(placed, total) !== null;
  const createLists = () => (isPlaced
    ? [joinByPosition(placed, total), ...shots.filter((shot) => !placed.includes(shot)).map((shot) => createList(shot))]
    : shots.map((shot) => createList(shot)));
  const attempts = [false, true].map((trustsSum) => {
    const joined = joinInTurn(createLists(), total, trustsSum);
    joined.doubts.isMisplaced = placed.length > 1 && !isPlaced;
    if (isPlaced && placed.length === shots.length) joined.rowCount = placed[0].result.scroll.rowCount;
    return joined;
  });
  return attempts.find(({ list, doubts }) => total && !doubts.isChanged && sizeOf(list, total.unit) === total.used) || attempts[0];
}

function joinInTurn(lists, total, trustsSum) {
  const [list, ...rest] = lists;
  const doubts = { isUnsure: false, isAmbiguous: false, hasConflict: false, isChanged: false };
  while (rest.length) {
    // Take the view with the most overlap next, so that scrolled views link up in any order.
    const next = rest
      .map((other, i) => ({ i, other, match: alignLists(list, other, total, trustsSum) }))
      .sort((a, b) => (b.match?.matched ?? -1) - (a.match?.matched ?? -1) || a.i - b.i)[0];
    rest.splice(next.i, 1);
    const { other, match } = next;
    // Without a total, a row that vanished between two views shows up as a longer match with a gap.
    const inOrder = total ? 0 : alignInOrder(list, other).length;
    const isGapped = !match?.isRepeat && inOrder > (match?.matched || 0) && inOrder >= 3 &&
      inOrder * 2 >= Math.min(list.slots.size, other.slots.size);
    if (!match || isGapped) {
      if (!joinChangedList(list, other)) doubts.isChanged = true;
      else if (!total) doubts.isUnsure = true;
      continue;
    }
    // Certain readings that differ are different artifacts, unless the total has no room for both.
    joinLists(list, other, match, !total || match.size <= total.used);
    if (match.conflicts) doubts.hasConflict = true;
    if (match.isAmbiguous) doubts.isAmbiguous = true;
    if (match.isUnsure || (!total && !match.isRepeat)) doubts.isUnsure = true;
  }
  return { list, doubts };
}

function describeAmount(amount, unit) {
  if (unit === "tons") return `${amount} ton${amount === 1 ? "" : "s"}`;
  return `${amount} artifact${amount === 1 ? "" : "s"}`;
}

/** The rows of a list with known places that were read in no screenshot, counted from 1. */
function findUnseenRows({ list, rowCount }, total) {
  // A storage also has rows for the artifacts it could still take.
  const filled = total?.unit === "count" ? Math.ceil(total.used / list.columns) : rowCount;
  const seen = new Set([...list.slots.keys(), ...list.hidden].map((slot) => Math.floor(slot / list.columns)));
  return Array.from({ length: Math.min(rowCount, filled) }, (_, row) => row).filter((row) => !seen.has(row)).map((row) => row + 1);
}

function describeRows(rows) {
  if (!rows.length) return "";
  return ` Nothing was read in row${rows.length === 1 ? "" : "s"} ${rows.join(", ")} of the list.`;
}

/** Combine all distinct screenshots of one place. */
function mergePlace(name, shots) {
  // Work in an order that depends only on what the screenshots show, not on how they were uploaded.
  const contents = ({ items }) => JSON.stringify(items.map(({ artifact: a }) => [a.row, a.col, kindOf(a), a.uncertain]));
  const ordered = [...shots].sort((a, b) =>
    b.items.length - a.items.length ||
    contents(a).localeCompare(contents(b)) ||
    String(a.result.filename).localeCompare(String(b.result.filename)));
  const totals = [...new Set(ordered.map(({ result }) => result.total?.used ?? null))]
    .filter((used) => used !== null)
    .sort((a, b) => b - a);
  const total = ordered.find(({ result }) => result.total?.used === totals[0])?.result.total ?? null;

  const warnings = [];
  let list = null;
  let isChanged = false;
  let isOutdated = false;
  let unseenRows = [];
  // A screenshot without a readable total is assumed to belong with the largest one.
  for (const used of totals.length ? totals : [null]) {
    const group = ordered.filter(({ result }) => (result.total?.used ?? totals[0] ?? null) === used);
    const groupTotal = used === null ? null : { used, unit: total.unit };
    const joined = joinSameTotal(group, groupTotal);
    const { doubts } = joined;
    if (doubts.isChanged) isChanged = true;
    const isComplete = groupTotal && sizeOf(joined.list, total.unit) === used;
    if (doubts.isAmbiguous || (doubts.isUnsure && !isComplete)) {
      warnings.push(`${name}: the screenshots could overlap in more than one way${groupTotal ? "" : " and no total confirms the count"}. Check the count.`);
    }
    if (doubts.hasConflict) {
      warnings.push(`${name}: some artifacts were read differently in two screenshots of the same rows. Check them in Review scan.`);
    }
    if (doubts.isMisplaced && !doubts.isChanged && !doubts.hasConflict) {
      warnings.push(`${name}: the scrollbars and the artifacts do not agree on how the screenshots overlap, so the contents may have changed between them. Check the count.`);
    }
    if (joined.rowCount && totals.length < 2) unseenRows = findUnseenRows(joined, total);
    // Scrollbars settle the overlap, but without a total nothing confirms it. One view that holds everything needs no check.
    if (joined.rowCount && !groupTotal && joined.list.slots.size > Math.max(...group.map(({ items }) => items.length))) {
      warnings.push(`${name}: the screenshots were lined up by their scrollbars, but no total confirms the count.${describeRows(unseenRows)} Check the count.`);
    }
    if (!list) list = joined.list;
    else if (joinChangedList(list, joined.list)) isOutdated = true;
    else isChanged = true;
  }

  const seenTotals = totals.length > 1 ? ` (totals ${totals.join(", ")}${total.unit === "tons" ? " tons" : ""})` : "";
  if (isChanged) {
    warnings.push(`${name}: the contents seem to have changed between screenshots${seenTotals}. Rows that did not match were all kept, so remove any outdated screenshot.`);
  } else if (isOutdated) {
    warnings.push(`${name}: the screenshots show different totals${seenTotals}, so some are older. The fullest list was used. Remove any outdated screenshot.`);
  }
  if (total) {
    const found = sizeOf(list, total.unit);
    const missing = total.used - found;
    if (missing > 0) {
      const cargo = total.unit === "tons" ? " Other cargo may also count toward the total." : "";
      warnings.push(`${name}: ${describeAmount(missing, total.unit)} may be missing. The screenshots show ${found} of ${total.used}.${describeRows(unseenRows)}${cargo}`);
    } else if (missing < 0 && !isChanged) {
      warnings.push(`${name}: found ${describeAmount(found, total.unit)}, but the total is ${total.used}. Some may be counted twice.`);
    }
  }
  return { entries: [...list.slots.values()], warnings };
}

/** Do two screenshots show the same rows, or clearly overlap, whatever place they are of? */
function looksRepeated(a, b) {
  if (a.total && b.total && (a.total.used !== b.total.used || a.total.unit !== b.total.unit)) return false;
  const [list, other] = [a, b].map((result) => createList({
    result, index: 0, items: result.artifacts.map((artifact, i) => ({ artifact, i })).filter(({ artifact }) => !artifact.carried),
  }));
  if (!list.slots.size || !other.slots.size || list.columns !== other.columns) return false;
  const largest = Math.max(list.slots.size, other.slots.size);
  return [...list.rows].flatMap((row) => [...other.rows].map((otherRow) => row - otherRow))
    .map((offset) => compareAt(list, other, offset))
    .some((c) => c.isRepeat || (!c.conflicts && c.matched > c.missed && (c.isDistinctive || c.matched === largest)));
}

/** Screenshots of an unknown place are never merged, so say which of them may count artifacts twice. */
function warnOfUnreadRepeats(originals) {
  const ordered = originals.map(({ result }) => result).sort((a, b) =>
    Boolean(b.locationKey) - Boolean(a.locationKey) || String(a.filename).localeCompare(String(b.filename)));
  return ordered.flatMap((result, i) => {
    const match = result.locationKey ? null : ordered.slice(0, i).find((earlier) => looksRepeated(result, earlier));
    if (!match) return [];
    return [`${result.filename}: the name of the place could not be read for certain, and this screenshot may repeat ${match.filename}. ` +
      "Both were counted, so remove one if they show the same place."];
  });
}

/**
 * Find artifacts shown in more than one screenshot.
 *
 * Returns, all by index into `results`:
 *  - results: the scan results without the repeats. An artifact that stays gets the certain readings
 *    of its repeats.
 *  - merges: {result, artifact, into, intoArtifact} for each repeat that was left out.
 *  - warnings: sentences for people about counts that may be off.
 */
export function dedupeScanResults(results) {
  const merges = [];
  const readings = new Map();
  const keyOf = (ref) => `${ref.result}:${ref.artifact}`;

  // 1. The same file twice is a repeat, even when its location could not be read.
  const originals = [];
  const byHash = new Map();
  results.forEach((result, index) => {
    const original = result.fileHash ? byHash.get(result.fileHash) : undefined;
    if (original === undefined) {
      if (result.fileHash) byHash.set(result.fileHash, index);
      originals.push({ result, index });
      return;
    }
    result.artifacts.forEach((_, i) => merges.push({ result: index, artifact: i, into: original, intoArtifact: i }));
  });

  // 2. Everything else can only repeat within one known place. The Carried Artifacts of a station are a
  // place of their own, because its total leaves them out.
  const places = new Map();
  for (const { result, index } of originals) {
    if (!result.locationKey) continue;
    for (const isCarried of [false, true]) {
      const items = result.artifacts
        .map((artifact, i) => ({ artifact, i }))
        .filter(({ artifact }) => Boolean(artifact.carried) === isCarried);
      if (!items.length) continue;
      const key = result.locationKey + (isCarried ? " carried" : "");
      const name = result.planet + (isCarried ? " (carried)" : "");
      if (!places.has(key)) places.set(key, { name, shots: [] });
      const section = isCarried ? { ...result, total: null, scroll: null, hiddenCards: [] } : result;
      places.get(key).shots.push({ result: section, index, items });
    }
  }
  const warnings = [];
  for (const [, { name, shots }] of [...places].sort(([a], [b]) => a.localeCompare(b))) {
    if (shots.length < 2) continue;
    const place = mergePlace(name, shots);
    warnings.push(...place.warnings);
    for (const { artifact, refs: [kept, ...repeats] } of place.entries) {
      readings.set(keyOf(kept), artifact);
      for (const repeat of repeats) {
        merges.push({ ...repeat, into: kept.result, intoArtifact: kept.artifact });
      }
    }
  }

  warnings.push(...warnOfUnreadRepeats(originals));

  // 3. A file repeat may point at an artifact that was itself merged. Point it at the one kept.
  const mergeOf = new Map(merges.map((merge) => [keyOf(merge), merge]));
  for (const merge of merges) {
    const next = mergeOf.get(keyOf({ result: merge.into, artifact: merge.intoArtifact }));
    if (next) Object.assign(merge, { into: next.into, intoArtifact: next.intoArtifact });
  }

  return {
    results: results.map((result, index) => {
      const artifacts = result.artifacts
        .map((artifact, i) => ({ artifact, key: keyOf({ result: index, artifact: i }) }))
        .filter(({ key }) => !mergeOf.has(key))
        .map(({ artifact, key }) => ({ ...(readings.get(key) || artifact) }));
      return { ...result, artifacts, count: artifacts.length };
    }),
    merges,
    warnings,
  };
}
