// S3 photo library, read live from S3. Nothing about the photos is stored in the database or on the server: every
// list is one S3 listing, every action an S3 copy / delete. Three folders of the bucket:
//   library  (S3_LIBRARY_PREFIX, e.g. Combined_Photos/)  the photos
//   trash    (S3_LIBRARY_TRASH_PREFIX)                    photos moved to trash, under the same file name
//   website  (S3_LIBRARY_WEBSITE_PREFIX)                  copies of the photos shown on the website (library.codes.js)
// S3 lists keys in name order only, 1,000 at a time, and cannot count or sort by size: the admin pages through the
// library by file name with Next / Previous; the website lists its own folder, whose copy names put it in size order.
import { env } from "../../config/env.js";
import { createCache } from "../../utils/cache.js";
import { logger } from "../../utils/logger.js";
import { decryptName, encryptName, websiteNameFor } from "./library.codes.js";
import * as s3 from "./library.storage.js";

export const SET_NAMES = ["all", "website", "trash"];
export const MAX_ACTION_IDS = 200;
export const PUBLIC_PAGE_SIZE = 20;

const folderOf = (set) => ({ all: s3.libraryPrefix(), website: s3.websitePrefix(), trash: s3.trashPrefix() })[set];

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

// ---------------------------------------------------------------- admin

const settled = (promise, fallback) => promise.catch((err) => {
  logger.warn({ err }, "S3 library: a lookup failed");
  return fallback;
});

export async function adminList({ set = "all", q = "", after = "", limit = 20 }) {
  const meta = { enabled: s3.libraryEnabled(), set, q, after: after || null, next: null, limit };
  if (!meta.enabled) return { data: [], meta };
  Object.assign(meta, {
    bucket: env.AWS_S3_BUCKET_NAME, prefix: s3.libraryPrefix(), trash_prefix: s3.trashPrefix(), website_prefix: s3.websitePrefix(),
  });

  const folder = folderOf(set);
  // Website copies are named by size and code: a search by file name means nothing there
  const { items, next } = await listImages(folder, { after, limit, startsWith: set === "website" ? "" : q });
  meta.next = next;

  const data = await mapLimit(items, 20, async (object) => {
    const name = object.Key.slice(folder.length);
    const row = {
      id: name,
      name,
      size_bytes: Number(object.Size),
      last_modified: object.LastModified ?? null,
      url: await settled(s3.signedImageUrl(object.Key), null),
    };
    if (set === "all") {
      // Is its website copy there? null when S3 did not answer: the card then says it could not tell
      const copy = await settled(s3.headObject(s3.websitePrefix() + websiteNameFor(name, row.size_bytes)), undefined);
      row.on_website = copy === undefined ? null : Boolean(copy);
    } else if (set === "website") {
      // The original file name, kept encrypted with the copy
      const copy = await settled(s3.headObject(object.Key), null);
      row.name = decryptName(copy?.metadata?.source) ?? null;
      row.on_website = true;
    }
    return row;
  });
  return { data, meta };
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

// Copies each photo to the website folder (a server-side copy; showing it again rewrites the same copy)
export const showOnWebsite = (names) => eachName(names, async (name) => {
  const source = s3.libraryPrefix() + name;
  const head = await s3.headObject(source);
  if (!head || head.size <= 0) return GONE;
  const sealed = encryptName(name);
  const copied = await s3.copyObject(source, s3.websitePrefix() + websiteNameFor(name, head.size), { metadata: sealed ? { source: sealed } : {} });
  return copied || GONE;
});

// Deletes each photo's website copy
export const hideFromWebsite = (names) => eachName(names, async (name) => {
  const head = await s3.headObject(s3.libraryPrefix() + name);
  if (!head) return `${GONE}: remove it in the “On website” tab`;
  await s3.deleteObject(s3.websitePrefix() + websiteNameFor(name, head.size));
  return true;
});

// Deletes website copies by their own names (the "On website" tab)
export const removeWebsiteCopies = (copyNames) => eachName(copyNames, async (copyName) => {
  await s3.deleteObject(s3.websitePrefix() + copyName);
  return true;
});

// Library → trash: off the website first, then copied to the trash folder, then removed from the library. A file of
// the same name already in the trash is never overwritten; a move that stopped half-way (copied, not yet removed)
// finishes when tried again.
export const moveToTrash = (names) => eachName(names, async (name) => {
  const from = s3.libraryPrefix() + name;
  const to = s3.trashPrefix() + name;
  const head = await s3.headObject(from);
  if (!head) return GONE;
  const inTrash = await s3.headObject(to);
  if (inTrash && !sameObject(inTrash, head)) return "A photo with this file name is already in the trash. Restore or delete that one first";
  await s3.deleteObject(s3.websitePrefix() + websiteNameFor(name, head.size));
  if (!inTrash && !(await s3.copyObject(from, to))) return GONE;
  await s3.deleteObject(from);
  return true;
});

// Trash → library (not back on the website). A photo of the same name now in the library is never overwritten.
export const restoreFromTrash = (names) => eachName(names, async (name) => {
  const from = s3.trashPrefix() + name;
  const to = s3.libraryPrefix() + name;
  const head = await s3.headObject(from);
  if (!head) return "No longer in the trash";
  const existing = await s3.headObject(to);
  if (existing && !sameObject(existing, head)) return "A photo with this file name is already in the photo folder";
  if (!existing && !(await s3.copyObject(from, to))) return "No longer in the trash";
  await s3.deleteObject(from);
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

// Each page of the website's list is one S3 listing, kept 30 seconds (cleared at once when an admin changes what is
// on the website). Its images are signed S3 links: visitors' browsers load them from S3, never through the API.
const publicPages = createCache({ ttlMs: 30_000, maxEntries: 5_000, maxStaleMs: 60_000, name: "s3-library-public-pages" });

export function publicList({ after = "" }) {
  if (!s3.libraryEnabled()) return Promise.resolve({ data: [], meta: { limit: PUBLIC_PAGE_SIZE, after: null, next: null } });
  return publicPages.get(after, async () => {
    const folder = s3.websitePrefix();
    const { items, next } = await listImages(folder, { after, limit: PUBLIC_PAGE_SIZE });
    const data = await Promise.all(items.map(async (object) => ({
      id: object.Key.slice(folder.length),
      src: await s3.signedImageUrl(object.Key, { visibility: "public" }),
    })));
    return { data, meta: { limit: PUBLIC_PAGE_SIZE, after: after || null, next } };
  });
}
