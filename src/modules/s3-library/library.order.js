// The website's photo order chosen by admins: photos shown FIRST (from page 1 on, in the order set here) and photos
// shown LAST (on the last pages). Every other photo comes between the two, in file-name order, as before.
//
// Kept as one small JSON object in the website folder (website-order.json, at most 2 × 1,000 file names): no database,
// and the photos themselves are never touched. Read at start-up and again every minute; every change is one
// read-change-write of that object, one at a time in this process, and written with an S3 conditional write (If-Match)
// so a change saved meanwhile by another admin or server is never lost: the change is then made again on the newer
// list.
//
// A photo of either list that is removed from the website is left out (library.index.js) and takes its place again
// when it is restored. One no longer in the photo folder is left out too; moved to trash, it leaves the list.
import { AppError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import * as s3 from "./library.storage.js";

export const LISTS = ["first", "last"];
export const MAX_PER_LIST = 1000;
const FRESH_MS = 60_000;
const RETRY_MS = 15_000; // after a failed first read, the pages use file-name order for this long before trying again
const ATTEMPTS = 4;

export const orderKey = () => `${s3.websitePrefix()}website-order.json`;

const empty = () => ({ first: [], last: [] });
const state = {
  lists: empty(), // list → [{ name, at }] in website order; `at`: when it was put in the lists (ms)
  where: new Map(), // name → { list, index }
  missing: new Set(), // names of the lists the last count did not find in the photo folder
  etag: null,
  exists: false,
  updatedAt: null,
  unreadable: false, // the stored object is not a website order (the website then uses file-name order only)
  loadedAt: 0,
  failedAt: 0,
  loading: null,
  version: 0,
};
let writes = 0; // a reload that began before a write must not bring back the older list
let queue = Promise.resolve();

const listeners = new Set();
export const onChange = (fn) => listeners.add(fn);
function changed() {
  state.version += 1;
  for (const fn of listeners) fn();
}

// The same rules as a file name sent to the admin routes: an image inside the folder
const validName = (n) => typeof n === "string" && n.length >= 1 && n.length <= 900 && !n.startsWith("/")
  && !/[\u0000-\u001f\u007f]/.test(n) && !n.split("/").some((part) => part === "." || part === "..") && s3.isImageKey(n);

function parse(text) {
  const data = JSON.parse(text);
  if (data?.version !== 1 || typeof data.lists !== "object" || data.lists === null) throw new Error("not a website order");
  if (data.prefix && data.prefix !== s3.libraryPrefix()) throw new Error(`made for the folder ${data.prefix}`);
  const seen = new Set();
  const lists = empty();
  for (const list of LISTS) {
    for (const entry of Array.isArray(data.lists[list]) ? data.lists[list] : []) {
      const [name, at] = Array.isArray(entry) ? entry : [];
      if (!validName(name) || seen.has(name) || lists[list].length >= MAX_PER_LIST) continue;
      seen.add(name);
      lists[list].push({ name, at: Number.isFinite(at) ? at : 0 });
    }
  }
  return { lists, updatedAt: typeof data.updated_at === "string" ? data.updated_at : null };
}

function apply(lists, { etag, exists, updatedAt, unreadable = false }) {
  state.lists = lists;
  state.etag = etag;
  state.exists = exists;
  state.updatedAt = updatedAt;
  state.unreadable = unreadable;
  state.where = new Map();
  for (const list of LISTS) lists[list].forEach((e, index) => state.where.set(e.name, { list, index }));
  changed();
}

async function load() {
  const seq = writes;
  const object = await s3.getSmallObject(orderKey());
  if (seq !== writes) return; // a change was saved meanwhile: it is newer than what this read found
  state.loadedAt = Date.now();
  if (!object) {
    if (state.exists || state.version === 0) apply(empty(), { etag: null, exists: false, updatedAt: null });
    return;
  }
  if (state.exists && object.etag && object.etag === state.etag) return; // unchanged
  try {
    const parsed = parse(object.text);
    apply(parsed.lists, { etag: object.etag, exists: true, updatedAt: parsed.updatedAt });
  } catch (err) {
    logger.error({ err: err.message, key: orderKey() }, "S3 library: the website order cannot be read; the website shows file-name order until an admin saves the order again");
    apply(empty(), { etag: object.etag, exists: true, updatedAt: null, unreadable: true });
  }
}

export function reload() {
  state.loading ??= load()
    .catch((err) => {
      state.failedAt = Date.now();
      throw err;
    })
    .finally(() => {
      state.loading = null;
    });
  return state.loading;
}

// The order, read from S3 the first time and again in the background once a minute old. Not read yet and S3 failed
// a moment ago: nothing (the pages use file-name order meanwhile).
export async function ensureOrder() {
  if (!state.loadedAt) return Date.now() - state.failedAt < RETRY_MS ? undefined : reload();
  if (Date.now() - state.loadedAt > FRESH_MS) reload().catch((err) => logger.warn({ err }, "S3 library: could not read the website order again"));
  return undefined;
}

// ---------------------------------------------------------------- reading

export const loaded = () => state.loadedAt > 0;
export const version = () => state.version;
export const names = (list) => state.lists[list].map((e) => e.name);
export const where = (name) => state.where.get(name) ?? null;
export const has = (name) => state.where.has(name);
export const allNames = () => [...state.where.keys()];
export const isMissing = (name) => state.missing.has(name);
export const status = () => ({
  first: state.lists.first.length,
  last: state.lists.last.length,
  max: MAX_PER_LIST,
  updated_at: state.updatedAt,
  unreadable: state.unreadable,
});

// After a count: the names of the lists it did not find in the folder (left out until they are back)
export function setMissing(names) {
  const next = new Set(names);
  if (next.size === state.missing.size && [...next].every((n) => state.missing.has(n))) return;
  state.missing = next;
  changed();
}
export function markMissing(names) {
  let any = false;
  for (const n of names) {
    if (state.where.has(n) && !state.missing.has(n)) {
      state.missing.add(n);
      any = true;
    }
  }
  if (any) changed();
}
export function clearMissing(names) {
  let any = false;
  for (const n of names) any = state.missing.delete(n) || any;
  if (any) changed();
}

// ---------------------------------------------------------------- changing (one at a time)

function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

const body = (lists) => JSON.stringify({
  version: 1,
  prefix: s3.libraryPrefix(),
  updated_at: new Date().toISOString(),
  lists: Object.fromEntries(LISTS.map((list) => [list, lists[list].map((e) => [e.name, e.at])])),
});

// `change(lists)` edits a copy of the lists read just now and returns { changed, ... }. Saved with a conditional
// write; when someone else saved first, the change is made again on their list.
function mutate(change) {
  return serialized(async () => {
    for (let attempt = 1; ; attempt += 1) {
      await load();
      const lists = { first: [...state.lists.first], last: [...state.lists.last] };
      const result = change(lists);
      if (!result.changed) return result;
      const condition = state.etag ? { ifMatch: state.etag } : state.exists ? {} : { ifNoneMatch: "*" };
      try {
        const text = body(lists);
        const etag = await s3.putSmallObject(orderKey(), text, "application/json", condition);
        writes += 1;
        state.loadedAt = Date.now();
        apply(lists, { etag, exists: true, updatedAt: JSON.parse(text).updated_at });
        return result;
      } catch (err) {
        if (!(err instanceof s3.WriteConflictError)) throw err;
        if (attempt >= ATTEMPTS) {
          throw new AppError(409, "Someone else changed the website order at the same moment. Please try again.", { code: "ORDER_CONFLICT" });
        }
      }
    }
  });
}

const clampIndex = (position, length) => Math.min(Math.max(0, (Number.isInteger(position) ? position : Infinity) - 1), length);

// Puts `names` (in this order) into `list` at `position` (1 = the very first; none or past the end = at the end). A
// name already in either list moves there. Names that do not fit (the list is full) stay where they were: `full`.
export function pin(names, list, position) {
  return mutate((lists) => {
    const already = new Set(lists[list].map((e) => e.name));
    let room = MAX_PER_LIST - lists[list].length;
    const placed = [];
    const full = [];
    for (const name of names) {
      if (already.has(name)) placed.push(name); // moves inside the list: needs no room
      else if (room > 0) {
        placed.push(name);
        room -= 1;
      } else full.push(name);
    }
    const moving = new Set(placed);
    const previous = new Map();
    for (const l of LISTS) {
      for (const e of lists[l]) if (moving.has(e.name)) previous.set(e.name, e.at);
      lists[l] = lists[l].filter((e) => !moving.has(e.name));
    }
    const now = Date.now();
    lists[list].splice(clampIndex(position, lists[list].length), 0, ...placed.map((name) => ({ name, at: previous.get(name) ?? now })));
    return { changed: placed.length > 0, placed, full };
  });
}

// Moves one name of `list` to `position` (1-based; past the end = last)
export function move(name, list, position) {
  return mutate((lists) => {
    const from = lists[list].findIndex((e) => e.name === name);
    if (from < 0) return { changed: false, found: false };
    const [entry] = lists[list].splice(from, 1);
    const to = clampIndex(position, lists[list].length);
    lists[list].splice(to, 0, entry);
    return { changed: to !== from, found: true, position: to + 1 };
  });
}

// Takes names out of both lists: back to their file-name place
export function unpin(names) {
  return mutate((lists) => {
    const leaving = new Set(names);
    const removed = [];
    for (const l of LISTS) {
      lists[l] = lists[l].filter((e) => {
        if (!leaving.has(e.name)) return true;
        removed.push(e.name);
        return false;
      });
    }
    return { changed: removed.length > 0, removed };
  });
}

// Tests only
export function resetForTests() {
  state.lists = empty();
  state.where = new Map();
  state.missing = new Set();
  state.etag = null;
  state.exists = false;
  state.updatedAt = null;
  state.unreadable = false;
  state.loadedAt = 0;
  state.failedAt = 0;
  state.loading = null;
  writes = 0;
  queue = Promise.resolve();
  changed(); // the version only grows: nothing worked out from an earlier order is reused
}
