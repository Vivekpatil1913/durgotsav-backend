// S3 photo library, read live from S3. Nothing about the photos is stored in the database or on the server: every
// list is an S3 listing, every action an S3 copy / delete / small marker object. Three folders of the bucket:
//   library  (S3_LIBRARY_PREFIX, e.g. Combined_Photos/)  the photos; all of them are on the website unless removed
//   trash    (S3_LIBRARY_TRASH_PREFIX)                    photos moved to trash, under the same file name
//   website  (S3_LIBRARY_WEBSITE_PREFIX)                  markers of the photos removed from the website, and the
//                                                         saved photo count (library.index.js)
// Pages are numbered: the count and page map of library.index.js turn "page N" into one or two S3 listings.
// A file-name search and the trash page with Next / Previous (S3 cannot count those).
import { env } from "../../config/env.js";
import { createCache } from "../../utils/cache.js";
import { logger } from "../../utils/logger.js";
import * as index from "./library.index.js";
import * as s3 from "./library.storage.js";

export const SET_NAMES = ["all", "removed", "trash"];
export const PAGE_SIZES = [10, 20, 50, 100];
export const MAX_ACTION_IDS = 200;
export const PUBLIC_PAGE_SIZE = 10;
// The trash copy of a photo that was off the website: restoring it keeps it off
const REMOVED_FLAG = "website-removed";

// At most `limit` calls at once (the S3 requests of one admin action, or of one page)
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(lanes);
  return out;
}

// The next `limit` images of a folder after the file `after` (names relative to the folder), in S3's order. Other
// files (documents, folder markers) are skipped. One page reads at most SCAN_LIMIT keys, so a stretch of non-images
// never makes a request slow: the page then ends early, with `next` set to carry on from where it stopped.
const SCAN_LIMIT = 5_000;
export async function listImages(folder, { after = "", limit, startsWith = "" }) {
  const found = [];
  let startAfter = after ? folder + after : undefined;
  let truncated = true;
  let scanned = 0;
  while (found.length <= limit && truncated && scanned < SCAN_LIMIT) {
    const page = await s3.listKeys(folder + startsWith, { startAfter, maxKeys: Math.min(1000, limit + 11) });
    scanned += page.contents.length;
    for (const object of page.contents) if (s3.isLibraryImage(object)) found.push(object);
    truncated = page.truncated && page.contents.length > 0;
    if (page.contents.length) startAfter = page.contents.at(-1).Key;
  }
  const items = found.slice(0, limit);
  const next = found.length > limit ? items.at(-1).Key : truncated ? startAfter : null;
  return { items, next: next ? next.slice(folder.length) : null };
}

const totalPages = (total, limit) => (total === null ? null : Math.max(1, Math.ceil(total / limit)));

// ---------------------------------------------------------------- admin

const settled = (promise, fallback) => promise.catch((err) => {
  logger.warn({ err }, "S3 library: a lookup failed");
  return fallback;
});

const photoRow = async (name, object) => ({
  id: name,
  name,
  size_bytes: Number(object.Size ?? object.size ?? 0),
  last_modified: object.LastModified ?? object.lastModified ?? null,
  url: await settled(s3.signedImageUrl(s3.libraryPrefix() + name), null),
});

// set=all      every photo of the folder by page number (or, with a search, by Next cursor), with its website status
// set=removed  the photos removed from the website, by page number
// set=trash    the trash folder, by Next cursor
export async function adminList({ set = "all", q = "", after = "", page = 1, limit = 20 }) {
  const meta = { enabled: s3.libraryEnabled(), set, q, limit };
  if (!meta.enabled) return { data: [], meta };
  Object.assign(meta, { bucket: env.AWS_S3_BUCKET_NAME, prefix: s3.libraryPrefix(), trash_prefix: s3.trashPrefix(), website_prefix: s3.websitePrefix() });
  await index.ensureRemoved();
  Object.assign(meta, index.countStatus());

  if (set === "removed") {
    const names = index.removedNames();
    const pages = totalPages(names.length, limit);
    const current = Math.min(page, pages);
    const data = await mapLimit(names.slice((current - 1) * limit, current * limit), 20, async (name) => {
      // The photo itself: its size, and whether it is still in the folder (null when S3 did not answer)
      const head = await settled(s3.headObject(s3.libraryPrefix() + name), undefined);
      const row = head ? await photoRow(name, head) : { id: name, name, size_bytes: null, last_modified: null, url: null };
      return { ...row, on_website: false, in_folder: head === undefined ? null : Boolean(head) };
    });
    Object.assign(meta, { mode: "pages", page: current, total: names.length, totalPages: pages, has_next: current < pages });
    return { data, meta };
  }

  if (set === "trash" || q) {
    // S3 cannot count the matches of a search or the trash: these page with Next / Previous
    const folder = set === "trash" ? s3.trashPrefix() : s3.libraryPrefix();
    const { items, next } = await listImages(folder, { after, limit, startsWith: q });
    const data = await mapLimit(items, 20, async (object) => {
      const name = object.Key.slice(folder.length);
      return {
        id: name,
        name,
        size_bytes: Number(object.Size),
        last_modified: object.LastModified ?? null,
        url: await settled(s3.signedImageUrl(object.Key), null),
        ...(set === "trash" ? {} : { on_website: !index.isRemoved(name) }),
      };
    });
    Object.assign(meta, { mode: "cursor", after: after || null, next });
    return { data, meta };
  }

  const total = meta.library_total;
  const pages = totalPages(total, limit);
  const current = pages === null ? page : Math.min(page, pages);
  const { items, hasNext } = await index.readPage({ offset: (current - 1) * limit, limit, visible: false });
  const data = await mapLimit(items, 20, async (object) => {
    const name = object.Key.slice(s3.libraryPrefix().length);
    return { ...(await photoRow(name, object)), on_website: !index.isRemoved(name) };
  });
  Object.assign(meta, { mode: "pages", page: current, total, totalPages: pages, has_next: pages === null ? hasNext : current < pages });
  return { data, meta };
}

// Counts the folder again now (an admin asked: e.g. after uploading photos to S3); answers at once
export function recountNow() {
  if (!s3.libraryEnabled()) return { enabled: false };
  index.recount().catch(() => {});
  return index.countStatus();
}

// Runs `work` for each name (a few at a time) → { ok: [names], failed: [{ id, name, reason }] }. `work` returns true
// when done, or the reason it was not.
async function eachName(names, work) {
  const results = await mapLimit(names, 16, async (name) => {
    try {
      return [name, await work(name)];
    } catch (err) {
      if (!err?.status) logger.error({ err, name }, "S3 library: action failed");
      return [name, err?.status ? err.message : "Something went wrong. Please try again"];
    }
  });
  const ok = [];
  const failed = [];
  for (const [name, outcome] of results) {
    if (outcome === true) ok.push(name);
    else failed.push({ id: name, name, reason: outcome });
  }
  if (ok.length) publicPages.clear();
  return { ok, failed };
}

const GONE = "No longer in the photo folder";
const sameObject = (a, b) => Boolean(a && b && a.size === b.size && a.etag && a.etag === b.etag);

// Off the website: an empty marker in the website folder. The photo itself stays where it is, untouched.
export const removeFromWebsite = (names) => eachName(names, async (name) => {
  if (!index.markerFits(name)) return "The file name is too long to remove it from the website";
  const head = await s3.headObject(s3.libraryPrefix() + name);
  if (!head) return GONE;
  await index.markRemoved(name);
  return true;
});

// Back on the website: its marker is deleted
export const restoreToWebsite = (names) => eachName(names, async (name) => {
  await index.unmarkRemoved(name);
  return true;
});

// Library → trash: copied to the trash folder, then removed from the library. A file of the same name already in the
// trash is never overwritten; a move that stopped half-way (copied, not yet removed) finishes when tried again. A
// photo that was off the website stays off when it is restored (the trash copy carries a flag).
export const moveToTrash = (names) => eachName(names, async (name) => {
  const from = s3.libraryPrefix() + name;
  const to = s3.trashPrefix() + name;
  const head = await s3.headObject(from);
  if (!head) return GONE;
  const inTrash = await s3.headObject(to);
  if (inTrash && !sameObject(inTrash, head)) return "A photo with this file name is already in the trash. Restore or delete that one first";
  const wasRemoved = index.isRemoved(name);
  const flag = wasRemoved ? { metadata: { ...head.metadata, [REMOVED_FLAG]: "1" } } : {};
  if (!inTrash && !(await s3.copyObject(from, to, flag))) return GONE;
  await s3.deleteObject(from);
  index.recordChange(name, -1);
  // The photo has moved either way: a marker left behind is left out of the counts by the next count
  if (wasRemoved) await index.unmarkRemoved(name).catch((err) => logger.warn({ err, name }, "S3 library: removed marker not deleted"));
  return true;
});

// Trash → library, and on the website again unless it was removed from it before. A photo of the same name now in the
// library is never overwritten.
export const restoreFromTrash = (names) => eachName(names, async (name) => {
  const from = s3.trashPrefix() + name;
  const to = s3.libraryPrefix() + name;
  const head = await s3.headObject(from);
  if (!head) return "No longer in the trash";
  const existing = await s3.headObject(to);
  if (existing && !sameObject(existing, head)) return "A photo with this file name is already in the photo folder";
  const flagged = head.metadata?.[REMOVED_FLAG] === "1";
  // Off the website before it is back in the folder, so it is never shown for a moment
  if (flagged && index.markerFits(name)) await index.markRemoved(name);
  if (!existing) {
    const { [REMOVED_FLAG]: _, ...metadata } = head.metadata ?? {};
    if (!(await s3.copyObject(from, to, flagged ? { metadata } : {}))) return "No longer in the trash";
  }
  await s3.deleteObject(from);
  index.recordChange(name, +1);
  return true;
});

// Deletes photos from the trash folder for good (never from anywhere else)
export const deleteForever = (names) => eachName(names, async (name) => {
  const key = s3.trashPrefix() + name;
  if (!(await s3.headObject(key))) return "No longer in the trash";
  await s3.deleteObject(key);
  return true;
});

// ---------------------------------------------------------------- public

// Each page of the website's list is one or two S3 listings, kept 30 seconds (dropped at once when an admin changes
// what is on the website, or a new count moves the pages). Its images are signed S3 links: visitors' browsers load
// them from S3, never through the API.
const publicPages = createCache({ ttlMs: 30_000, maxEntries: 5_000, maxStaleMs: 60_000, name: "s3-library-public-pages" });
index.onChange(() => publicPages.clear());

export async function publicSummary() {
  if (!s3.libraryEnabled()) return { total: 0, counting: false, counted_at: null };
  await index.ensureRemoved();
  const status = index.countStatus();
  return { total: status.website_total, counting: status.counting, counted_at: status.counted_at };
}

export async function publicList({ page = 1 }) {
  const limit = PUBLIC_PAGE_SIZE;
  if (!s3.libraryEnabled()) return { data: [], meta: { page: 1, limit, total: 0, total_pages: 1, counting: false, has_next: false } };
  await index.ensureRemoved();
  return publicPages.get(page, async () => {
    const { total, counting } = await publicSummary();
    const pages = totalPages(total, limit);
    // A page past the end (the count fell, or a made-up number): nothing to read
    if (pages !== null && page > pages) return { data: [], meta: { page, limit, total, total_pages: pages, counting, has_next: false } };
    const offset = (page - 1) * limit;
    const { items, hasNext } = await index.readPage({ offset, limit, visible: true });
    const data = await Promise.all(items.map(async (object, i) => ({
      id: offset + i + 1,
      src: await s3.signedImageUrl(object.Key, { visibility: "public" }),
    })));
    return { data, meta: { page, limit, total, total_pages: pages, counting, has_next: pages === null ? hasNext : page < pages } };
  });
}
