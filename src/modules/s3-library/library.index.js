// The photo count, the page map and the list of photos removed from the website — all kept in S3, nothing in the
// database or on the server's disk.
//
// Count and page map. S3 cannot count a folder, and a listing can only start after a given file name, not at
// "photo 25,001". So one pass over the library folder (1,000 keys a request, in S3's own name order) counts its photos
// and notes the file name of every 1,000th one. With those notes, page N of any size is one or two listings: start
// after the nearest noted name, skip the few photos before the page, read the page. The pass runs in the background
// (at start-up and every S3_LIBRARY_RECOUNT_MINUTES; about 4,000 requests for 40 lakh photos, a few minutes) and its
// result is saved as one small JSON object in the website folder, so a restart needs no new pass. Trash and restore
// done from the admin page adjust the count at once; files added to the folder outside the admin page are counted by
// the next pass.
//
// Removed photos. Every photo of the folder is on the website unless an admin removed it. A removed photo has an
// empty marker object <website folder>removed/<file name>; the photo itself is never touched. The markers (few:
// admins remove only unwanted photos) are kept in memory and read again from S3 every minute.
//
// Website order. Admins may put photos first (page 1 on) or last (the last pages): library.order.js. Those photos are
// taken out of the file-name sequence here exactly like removed ones, and the website's pages put the two lists before
// and after it (library.service.js).
import { env } from "../../config/env.js";
import { AppError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import * as order from "./library.order.js";
import * as s3 from "./library.storage.js";

export const STEP = 1000;
let step = STEP; // tests use a smaller one
const MARKERS_FRESH_MS = 60_000;
// Keys one page read may walk. With the page map a read walks at most STEP keys plus the page; without one (the very
// first pass has not got that far yet) a page further in waits for the pass instead of walking the folder.
const SCAN_LIMIT = 20_000;
const SAVE_DELAY_MS = 15_000;
const RETRY_MS = 5 * 60_000;

// S3 lists keys in UTF-8 byte order; JavaScript compares strings by UTF-16 code units, which differs for some characters
export const byteOrder = (a, b) => (a === b ? 0 : Buffer.compare(Buffer.from(a), Buffer.from(b)));

// Number of entries of the byte-ordered array `sorted` that are <= name
function countUpTo(sorted, name) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (byteOrder(sorted[mid], name) <= 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function insertSorted(sorted, name) {
  const i = countUpTo(sorted, name);
  if (sorted[i - 1] !== name) sorted.splice(i, 0, name);
}
function removeSorted(sorted, name) {
  const i = countUpTo(sorted, name) - 1;
  if (i >= 0 && sorted[i] === name) sorted.splice(i, 1);
}
const sortBytes = (names) => names.map((n) => [Buffer.from(n), n]).sort((a, b) => Buffer.compare(a[0], b[0])).map(([, n]) => n);

export const removedPrefix = () => `${s3.websitePrefix()}removed/`;
const countKey = () => `${s3.websitePrefix()}photo-count.json`;

// ---------------------------------------------------------------- removed photos

const removed = {
  at: new Map(), // file name → when it was removed (ms)
  sorted: [], // the names, in S3's order
  stale: [], // markers whose photo the last pass did not find in the folder (left out of the counts), sorted
  loadedAt: 0,
  loading: null,
  edits: [], // { name, removed, time } made here: re-applied to a reload that was already listing
  version: 0, // changes whenever the list changes
};

function setRemoved(name, isRemoved, time = Date.now()) {
  removed.version += 1;
  if (isRemoved) {
    removed.at.set(name, time);
    insertSorted(removed.sorted, name);
  } else {
    removed.at.delete(name);
    removeSorted(removed.sorted, name);
  }
  removeSorted(removed.stale, name);
}

async function loadRemoved() {
  const started = Date.now();
  const folder = removedPrefix();
  const at = new Map();
  let startAfter;
  let truncated = true;
  while (truncated) {
    const page = await s3.listKeys(folder, { startAfter, maxKeys: 1000 });
    for (const object of page.contents) {
      const name = object.Key.slice(folder.length);
      if (s3.isImageKey(name)) at.set(name, new Date(object.LastModified ?? 0).getTime() || 0);
    }
    truncated = page.truncated && page.contents.length > 0;
    if (page.contents.length) startAfter = page.contents.at(-1).Key;
  }
  const edits = removed.edits.filter((e) => e.time >= started);
  for (const e of edits) {
    if (e.removed) at.set(e.name, e.time);
    else at.delete(e.name);
  }
  removed.edits = edits;
  removed.at = at;
  removed.sorted = sortBytes([...at.keys()]);
  removed.stale = removed.stale.filter((name) => at.has(name));
  removed.loadedAt = Date.now();
  removed.version += 1;
}

function reloadRemoved() {
  removed.loading ??= loadRemoved().finally(() => {
    removed.loading = null;
  });
  return removed.loading;
}

// The markers, read from S3 the first time and again in the background once a minute old
export async function ensureRemoved() {
  if (!removed.loadedAt) return reloadRemoved();
  if (Date.now() - removed.loadedAt > MARKERS_FRESH_MS) {
    reloadRemoved().catch((err) => logger.warn({ err }, "S3 library: could not read the removed-photo list again"));
  }
  return undefined;
}

export const isRemoved = (name) => removed.at.has(name);

// Removed photos, in S3's order: names (all markers) and how many of them count (photos still in the folder)
export const removedNames = () => removed.sorted;
const removedCount = () => removed.sorted.length - removed.stale.length;
const removedUpTo = (name) => countUpTo(removed.sorted, name) - countUpTo(removed.stale, name);

const markerKey = (name) => removedPrefix() + name;
export const markerFits = (name) => Buffer.byteLength(markerKey(name)) <= 1024;

export async function markRemoved(name) {
  await s3.putSmallObject(markerKey(name), "");
  const time = Date.now();
  setRemoved(name, true, time);
  removed.edits.push({ name, removed: true, time });
  notify();
}

export async function unmarkRemoved(name) {
  await s3.deleteObject(markerKey(name));
  const time = Date.now();
  setRemoved(name, false);
  removed.edits.push({ name, removed: false, time });
  notify();
}

// ---------------------------------------------------------------- website order (what the pages show)

// The two lists as the website shows them: without photos removed from the website or no longer in the folder. With
// the same names in S3's order, to take them out of the file-name sequence. Worked out again only after a change.
let shown = null;
export function websiteOrder() {
  const key = `${order.version()}:${removed.version}`;
  if (shown?.key === key) return shown;
  const ok = (name) => !removed.at.has(name) && !order.isMissing(name);
  const first = order.names("first").filter(ok);
  const last = order.names("last").filter(ok);
  shown = {
    key,
    first,
    last,
    hidden: {
      none: { sorted: [], set: new Set() },
      first: { sorted: sortBytes(first), set: new Set(first) },
      all: { sorted: sortBytes([...first, ...last]), set: new Set([...first, ...last]) },
    },
  };
  return shown;
}
order.onChange(() => notify());

// The order read from S3 once, then refreshed in the background. Not readable: the pages use file-name order alone
// (the order only arranges the photos; it never decides whether one is shown).
export async function ensureOrderSafe() {
  try {
    await order.ensureOrder();
  } catch (err) {
    logger.warn({ err }, "S3 library: the website order could not be read; showing file-name order");
  }
}

// ---------------------------------------------------------------- count and page map

// map:  the last finished pass { total, checkpoints: [[name, photos up to and including it]], builtAt, seconds }
// pass: the pass in progress (same shape while it grows, plus `cursor`: the last name it has read)
let map = null;
let pass = null;
let started = false;
let saveTimer = null;
const listeners = new Set();

// Called when what the website shows may have moved (cached website pages are then dropped)
export const onChange = (fn) => listeners.add(fn);
function notify() {
  for (const fn of listeners) fn();
}

// A photo `name` entered (+1) or left (-1) the folder through the admin page
export function recordChange(name, delta) {
  for (const target of [map, pass]) {
    if (!target) continue;
    // The pass counts names after its cursor itself when it reaches them
    if (target === pass && (pass.cursor === null || byteOrder(name, pass.cursor) > 0)) continue;
    const cps = target.checkpoints;
    let lo = 0;
    let hi = cps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byteOrder(cps[mid][0], name) < 0) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < cps.length; i++) cps[i][1] += delta;
    target.total += delta;
  }
  if (map) scheduleSave();
  notify();
}

// The nearest noted name at or before `offset` (0-based position among all photos, or among the website's file-name
// sequence: without removed photos, nor the ones of the website order in `hidden`)
function locate(source, offset, visible, hidden) {
  const cps = source?.checkpoints ?? [];
  const posAt = (i) => cps[i][1] - (visible ? removedUpTo(cps[i][0]) + countUpTo(hidden.sorted, cps[i][0]) : 0);
  let lo = 0;
  let hi = cps.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (posAt(mid) <= offset) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best < 0 ? { after: "", pos: 0 } : { after: cps[best][0], pos: posAt(best) };
}

const stillCounting = () => new AppError(503, "The photos are still being counted. Please try this page again in a minute.", { code: "PHOTOS_COUNTING" });

// Photos at positions offset … offset + limit - 1 of the folder, in S3's name order: all of them (admin), or only
// those on the website (`visible`), leaving out the website order's photos too (`hide`: "first", "all" or "none"),
// which the website shows elsewhere. Returns { items: S3 objects, hasNext }.
export async function readPage({ offset, limit, visible, hide = "none" }) {
  if (visible) await Promise.all([ensureRemoved(), ensureOrderSafe()]);
  if (!map && !pass && started) recount().catch(() => {});
  const hidden = visible ? websiteOrder().hidden[hide] : websiteOrder().hidden.none;
  const start = locate(map ?? pass, offset, visible, hidden);
  const folder = s3.libraryPrefix();
  let skip = offset - start.pos;
  const items = [];
  let startAfter = start.after ? folder + start.after : undefined;
  let truncated = true;
  let scanned = 0;
  while (items.length <= limit && truncated) {
    if (scanned >= SCAN_LIMIT) throw stillCounting();
    const page = await s3.listKeys(folder, { startAfter, maxKeys: Math.min(1000, skip + limit + 1 - items.length + 20) });
    scanned += page.contents.length;
    for (const object of page.contents) {
      if (!s3.isLibraryImage(object)) continue;
      if (visible) {
        const name = object.Key.slice(folder.length);
        if (removed.at.has(name) || hidden.set.has(name)) continue;
      }
      if (skip > 0) skip -= 1;
      else if (items.length <= limit) items.push(object);
    }
    truncated = page.truncated && page.contents.length > 0;
    if (page.contents.length) startAfter = page.contents.at(-1).Key;
  }
  return { items: items.slice(0, limit), hasNext: items.length > limit };
}

// What the pages show above the photos
export function countStatus() {
  const total = map ? map.total : null;
  const hidden = removedCount();
  return {
    counting: !map,
    recounting: Boolean(pass),
    counted_at: map?.builtAt ?? null,
    count_seconds: map?.seconds ?? null,
    scanned: pass ? pass.total : null,
    library_total: total,
    removed_total: hidden,
    website_total: total === null ? null : Math.max(0, total - hidden),
  };
}

// Starts a pass (or returns the one running); resolves when it has finished
export function recount() {
  if (pass) return pass.promise;
  const current = { total: 0, checkpoints: [], cursor: null, startedAt: Date.now(), seen: new Set(),
    // The photos of the website order when the pass began: each is checked against the whole folder
    ordered: order.loaded() ? new Set(order.allNames()) : null, seenOrdered: new Set() };
  pass = current;
  current.promise = runPass(current).finally(() => {
    if (pass === current) pass = null;
  });
  return current.promise;
}

async function runPass(current) {
  try {
    await ensureRemoved();
  } catch (err) {
    logger.warn({ err }, "S3 library: removed-photo list unavailable; counting anyway");
  }
  const folder = s3.libraryPrefix();
  let startAfter;
  let truncated = true;
  try {
    while (truncated) {
      const page = await s3.listKeys(folder, { startAfter, maxKeys: 1000 });
      for (const object of page.contents) {
        if (!s3.isLibraryImage(object)) continue;
        const name = object.Key.slice(folder.length);
        current.total += 1;
        if (removed.at.has(name)) current.seen.add(name);
        if (current.ordered?.has(name)) current.seenOrdered.add(name);
        if (current.total % step === 0) current.checkpoints.push([name, current.total]);
      }
      truncated = page.truncated && page.contents.length > 0;
      if (page.contents.length) {
        startAfter = page.contents.at(-1).Key;
        current.cursor = startAfter.slice(folder.length);
      }
    }
  } catch (err) {
    logger.error({ err, counted: current.total }, "S3 library: counting the photos failed");
    if (started && !map) setTimeout(() => recount().catch(() => {}), RETRY_MS).unref();
    throw err;
  }
  const seconds = Math.round((Date.now() - current.startedAt) / 1000);
  map = { total: current.total, checkpoints: current.checkpoints, builtAt: new Date().toISOString(), seconds };
  // Markers removed before the pass began whose photo it did not find: no longer in the folder, left out of the counts
  removed.stale = sortBytes([...removed.at].filter(([name, at]) => at < current.startedAt && !current.seen.has(name)).map(([name]) => name));
  // Photos of the website order when the pass began that it did not find: left out until they are back
  if (current.ordered) order.setMissing([...current.ordered].filter((name) => order.has(name) && !current.seenOrdered.has(name)));
  logger.info({ photos: map.total, removed: removedCount(), seconds }, "S3 library: photos counted");
  notify();
  await save().catch((err) => logger.warn({ err }, "S3 library: could not save the photo count"));
  return countStatus();
}

// ---------------------------------------------------------------- saved copy of the count (website folder)

async function save() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!map) return;
  const body = JSON.stringify({
    version: 1, prefix: s3.libraryPrefix(), step, total: map.total, built_at: map.builtAt, seconds: map.seconds, checkpoints: map.checkpoints,
  });
  await s3.putSmallObject(countKey(), body, "application/json");
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => save().catch((err) => logger.warn({ err }, "S3 library: could not save the photo count")), SAVE_DELAY_MS);
  saveTimer.unref?.();
}

async function loadSaved() {
  const text = await s3.getSmallObjectText(countKey());
  if (!text) return;
  const saved = JSON.parse(text);
  const valid = saved?.version === 1 && saved.prefix === s3.libraryPrefix() && Number.isSafeInteger(saved.total) && saved.total >= 0
    && Array.isArray(saved.checkpoints) && !Number.isNaN(Date.parse(saved.built_at))
    && saved.checkpoints.every((c, i, all) => Array.isArray(c) && typeof c[0] === "string" && Number.isSafeInteger(c[1])
      && (i === 0 || c[1] >= all[i - 1][1]));
  if (!valid) {
    logger.warn("S3 library: the saved photo count is not usable; counting again");
    return;
  }
  if (!map) map = { total: saved.total, checkpoints: saved.checkpoints, builtAt: saved.built_at, seconds: saved.seconds ?? null };
}

// At server start-up: read the removed list and the saved count, count again when the saved one is missing or old,
// then every S3_LIBRARY_RECOUNT_MINUTES (0 = only at start-up and when an admin asks)
export async function startLibraryIndex() {
  if (!s3.libraryEnabled() || started) return;
  started = true;
  const [markers, saved, ordered] = await Promise.allSettled([reloadRemoved(), loadSaved(), order.reload()]);
  if (markers.status === "rejected") logger.warn({ err: markers.reason }, "S3 library: could not read the removed-photo list");
  if (ordered.status === "rejected") logger.warn({ err: ordered.reason }, "S3 library: could not read the website order");
  if (saved.status === "rejected") logger.warn({ err: saved.reason }, "S3 library: could not read the saved photo count");
  const every = env.S3_LIBRARY_RECOUNT_MINUTES * 60_000;
  const age = map ? Date.now() - Date.parse(map.builtAt) : Infinity;
  if (!map || (every > 0 && age >= every)) recount().catch(() => {});
  if (every > 0) setInterval(() => recount().catch(() => {}), every).unref();
}

// Tests only: forget everything kept in memory; `every` notes every n-th photo instead of every 1,000th
export function resetForTests({ every = STEP } = {}) {
  step = every;
  started = false;
  map = null;
  pass = null;
  removed.at = new Map();
  removed.sorted = [];
  removed.stale = [];
  removed.loadedAt = 0;
  removed.edits = [];
  removed.version += 1;
  shown = null;
  order.resetForTests();
}
