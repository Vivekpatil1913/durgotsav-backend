// S3 photo library (Combined_Photos), read live from S3: every photo is on the website unless an admin removes it (an
// empty marker in the website folder; the photo itself is never touched), the count and page map (numbered pages of
// any size, direct jumps, one or two listings a page), the public /photos pages (10 a page, with the total), trash /
// restore / delete forever keeping the count right without a new count, the website order (photos shown first / last,
// one small JSON file in the website folder), failures, permissions, and nothing about the photos in the database. The S3 transport is an in-memory fake that keeps keys in byte order and answers at most 7
// keys a listing (so multi-request pages are exercised); live access is checked with `npm run s3:check -- --write`
// on the server.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand,
} from "@aws-sdk/client-s3";
import { ADMIN, resetDatabase } from "./helpers.js";

process.env.AWS_REGION = "ap-south-1";
process.env.AWS_S3_BUCKET_NAME = "amrut-durgotsav";
process.env.S3_LIBRARY_PREFIX = "Combined_Photos/";
process.env.S3_LIBRARY_TRASH_PREFIX = "Combined_Photos_Trash/";
process.env.S3_LIBRARY_WEBSITE_PREFIX = "Website_Photos/";

const PREFIX = "Combined_Photos/";
const TRASH = "Combined_Photos_Trash/";
const WEB = "Website_Photos/";
const MARKERS = `${WEB}removed/`;
const ORDER_FILE = `${WEB}website-order.json`;
const EVERY = 4; // the page map notes every 4th photo here (every 1,000th in production)

let app;
let pool;
let token;
let index;
const auth = (t = token) => ({ Authorization: `Bearer ${t}` });

// ---- fake S3
const objects = new Map();
const faults = { list: 0, head: 0, orderGet: 0, orderPut: 0 };
// beforeOrderPut: runs before each write of the website order while set (another server saving in between)
const hooks = { beforeOrderPut: null };
let etagSeq = 0;
const newEtag = () => `"e${++etagSeq}"`;
const calls = { list: 0, starts: [] };
let gate = null; // { at: n, open: Promise } holds the n-th listing of a count until opened
let countListings = 0;
const awsError = (name, status) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const putFake = (key, size, extra = {}) => objects.set(key, {
  size, etag: newEtag(), modified: new Date(), metadata: {}, ...extra,
});
const putText = (key, body) => putFake(key, Buffer.byteLength(body), { body, contentType: "application/json" });
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const keysIn = (prefix) => [...objects.keys()].filter((k) => k.startsWith(prefix)).sort(byteOrder);

async function fakeSend(cmd) {
  const input = cmd.input;
  if (cmd instanceof ListObjectsV2Command) {
    // Listings of the photo folder only (the removed list may be re-read in the background at any time)
    if (input.Prefix === PREFIX) {
      calls.list += 1;
      calls.starts.push(input.StartAfter ?? null);
    }
    if (faults.list > 0 && input.Prefix === PREFIX) {
      faults.list -= 1;
      throw awsError("InternalError", 500);
    }
    if (input.Prefix === PREFIX && input.MaxKeys === 1000) {
      countListings += 1;
      if (gate && countListings === gate.at) await gate.open;
    }
    const keys = keysIn(input.Prefix).filter((k) => !input.StartAfter || byteOrder(k, input.StartAfter) > 0);
    const page = keys.slice(0, Math.min(7, input.MaxKeys ?? 1000));
    return {
      Contents: page.map((k) => ({ Key: k, Size: objects.get(k).size, ETag: objects.get(k).etag, LastModified: objects.get(k).modified })),
      IsTruncated: keys.length > page.length,
    };
  }
  if (cmd instanceof HeadObjectCommand) {
    if (faults.head > 0) {
      faults.head -= 1;
      throw awsError("InternalError", 500);
    }
    const object = objects.get(input.Key);
    if (!object) throw awsError("NotFound", 404);
    return { ETag: object.etag, ContentLength: object.size, LastModified: object.modified, Metadata: object.metadata };
  }
  if (cmd instanceof CopyObjectCommand) {
    const source = decodeURIComponent(input.CopySource.slice(input.Bucket.length + 1));
    const object = objects.get(source);
    if (!object) throw awsError("NoSuchKey", 404);
    objects.set(input.Key, {
      ...object,
      modified: new Date(),
      metadata: input.MetadataDirective === "REPLACE" ? { ...input.Metadata } : object.metadata,
      contentType: input.ContentType,
    });
    return {};
  }
  if (cmd instanceof PutObjectCommand) {
    assert.ok(input.Key.startsWith(WEB), "only the website folder is ever written to directly");
    if (input.Key === ORDER_FILE) {
      if (faults.orderPut > 0) {
        faults.orderPut -= 1;
        throw awsError("InternalError", 500);
      }
      hooks.beforeOrderPut?.();
    }
    // S3 conditional writes
    const existing = objects.get(input.Key);
    if (input.IfNoneMatch === "*" && existing) throw awsError("PreconditionFailed", 412);
    if (input.IfMatch && !existing) throw awsError("NoSuchKey", 404);
    if (input.IfMatch && existing.etag !== input.IfMatch) throw awsError("PreconditionFailed", 412);
    const body = String(input.Body ?? "");
    const etag = newEtag();
    objects.set(input.Key, { size: Buffer.byteLength(body), etag, modified: new Date(), metadata: {}, body, contentType: input.ContentType });
    return { ETag: etag };
  }
  if (cmd instanceof GetObjectCommand) {
    if (input.Key === ORDER_FILE && faults.orderGet > 0) {
      faults.orderGet -= 1;
      throw awsError("InternalError", 500);
    }
    const object = objects.get(input.Key);
    if (!object) throw awsError("NoSuchKey", 404);
    return { ETag: object.etag, Body: { transformToString: async () => object.body ?? "" } };
  }
  if (cmd instanceof DeleteObjectCommand) {
    objects.delete(input.Key);
    return {};
  }
  throw new Error(`unexpected command ${cmd.constructor.name}`);
}

// 23 photos of distinct sizes, two with Marathi names (S3 sorts by UTF-8 bytes), plus things that are not photos
const SIZES = [17, 3, 22, 9, 1, 14, 20, 6, 11, 2, 23, 8, 15, 19, 4, 12, 21, 7, 16, 10, 5, 18, 13];
const nameOf = (i) => `01-11-2026_Person${String(i).padStart(2, "0")}_98765432${String(i).padStart(2, "0")} (1).${i % 3 ? "jpg" : "webp"}`;
const NAMES = [...SIZES.map((_, i) => nameOf(i + 1)), "01-11-2026_आलिशा_पठाण_9174900001.jpg", "02-11-2026_गौरी_बडे_9284987730.png"];
const ORDER = [...NAMES].sort(byteOrder);
const sizeOf = (name) => (SIZES[NAMES.indexOf(name)] ?? 30) * 1000;

const list = (query, t) => request(app).get("/api/admin/s3-library").query(query).set(auth(t));
const act = (path, body, t) => request(app).post(`/api/admin/s3-library/${path}`).set(auth(t)).send(body);
const photos = (page) => request(app).get("/api/photos").query(page === undefined ? {} : { page });
const keyOfLink = (src) => decodeURIComponent(new URL(src).pathname.slice(1));

// Every photo of the admin list, page by page (numbered pages)
async function adminPages(limit, query = {}) {
  const first = await list({ ...query, limit });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const pages = [first.body];
  for (let p = 2; p <= (first.body.meta.totalPages ?? 0); p++) {
    const res = await list({ ...query, limit, page: p });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    pages.push(res.body);
  }
  return pages;
}

// Every photo of a cursor list (search, trash), walking its Next cursors
async function walk(query) {
  const rows = [];
  let afterKey = "";
  for (let i = 0; i < 50; i++) {
    const res = await list({ ...query, after: afterKey });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.meta.mode, "cursor");
    rows.push(...res.body.data);
    if (!res.body.meta.next) return rows;
    afterKey = res.body.meta.next;
  }
  throw new Error("too many pages");
}

// The website's photos, as file names, page by page
async function publicPages() {
  const first = await photos(1);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const pages = [first.body];
  for (let p = 2; p <= first.body.meta.total_pages; p++) pages.push((await photos(p)).body);
  return pages.map((page) => page.data.map((photo) => keyOfLink(photo.src).slice(PREFIX.length)));
}

// What the admin pages show now, against what a fresh count gives
async function assertSameAsFreshCount(limit = 10) {
  const now = (await adminPages(limit)).map((page) => page.data.map((r) => [r.name, r.on_website]));
  const status = (await list({ limit })).body.meta;
  await index.recount();
  const fresh = (await adminPages(limit)).map((page) => page.data.map((r) => [r.name, r.on_website]));
  const freshStatus = (await list({ limit })).body.meta;
  assert.deepEqual(now, fresh);
  for (const field of ["library_total", "removed_total", "website_total", "total", "totalPages"]) {
    assert.equal(status[field], freshStatus[field], field);
  }
}

before(async () => {
  await resetDatabase();
  const storage = await import("../src/modules/s3-library/library.storage.js");
  storage.libraryTransport.send = (cmd) => fakeSend(cmd);
  storage.libraryTransport.presign = async (cmd, { expiresIn }) => {
    assert.ok(cmd instanceof GetObjectCommand);
    return `https://${cmd.input.Bucket}.s3.ap-south-1.amazonaws.com/${encodeURIComponent(cmd.input.Key)}?X-Amz-Expires=${expiresIn}&X-Amz-Signature=fake`;
  };
  index = await import("../src/modules/s3-library/library.index.js");
  index.resetForTests({ every: EVERY });
  NAMES.forEach((name) => putFake(PREFIX + name, sizeOf(name)));
  putFake(`${PREFIX}notes.txt`, 50);
  putFake(`${PREFIX}01-11-2026_empty.jpg`, 0); // an image name with nothing in it
  putFake(PREFIX, 0); // the folder marker the S3 console creates
  putFake("Other_Folder/elsewhere.jpg", 999);
  // A copy made by the earlier "Show on website": no longer used, left alone
  putFake(`${WEB}000000017000_0123456789abcdef0123.jpg`, 17000);

  app = (await import("../src/app.js")).createApp();
  ({ pool } = await import("../src/db/pool.js"));
  token = (await request(app).post("/api/auth/login").send(ADMIN)).body.token;
});
after(async () => {
  await pool.end();
});

describe("S3 photo library: counts and numbered pages from S3 only", () => {
  test("before the first count, the first pages already list (no total yet)", async () => {
    const res = await list({ limit: 10 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.meta.enabled, true);
    assert.equal(res.body.meta.mode, "pages");
    assert.equal(res.body.meta.counting, true);
    assert.equal(res.body.meta.total, null);
    assert.equal(res.body.meta.has_next, true);
    assert.deepEqual(res.body.data.map((r) => r.name), ORDER.slice(0, 10));
    assert.ok(res.body.data.every((r) => r.on_website === true), "every photo is on the website by default");

    const count = await request(app).get("/api/photos/count");
    assert.deepEqual(count.body.data, { total: null, counting: true, counted_at: null });
    const second = await photos(2);
    assert.equal(second.status, 200);
    assert.equal(second.body.meta.total, null);
    assert.deepEqual(second.body.data.map((p) => keyOfLink(p.src).slice(PREFIX.length)), ORDER.slice(10, 20));
  });

  test("counted: total, pages of 10 / 20 / 50 / 100, every photo once, in S3's order", async () => {
    const status = await index.recount();
    assert.equal(status.library_total, NAMES.length, "photos only: no documents, empty files or folder markers");
    for (const limit of [10, 20, 50, 100]) {
      const pages = await adminPages(limit);
      assert.equal(pages[0].meta.total, NAMES.length);
      assert.equal(pages[0].meta.totalPages, Math.ceil(NAMES.length / limit));
      assert.deepEqual(pages.map((p) => p.meta.page), pages.map((_, i) => i + 1));
      assert.deepEqual(pages.flatMap((p) => p.data.map((r) => r.name)), ORDER);
      assert.deepEqual(pages.flatMap((p) => p.data.map((r) => r.size_bytes)), ORDER.map(sizeOf));
      assert.ok(pages.every((p) => p.data.every((r) => r.url.includes(encodeURIComponent(PREFIX + r.name)))));
    }
    assert.equal((await list({ limit: 15 })).status, 400, "page sizes are 10, 20, 50 or 100");
  });

  test("a direct jump starts at the nearest noted name: one or two listings, never the whole folder", async () => {
    const before = calls.list;
    calls.starts = [];
    const res = await list({ limit: 10, page: 3 });
    assert.deepEqual(res.body.data.map((r) => r.name), ORDER.slice(20));
    assert.equal(res.body.meta.page, 3);
    assert.equal(res.body.meta.has_next, false);
    assert.equal(calls.starts[0], PREFIX + ORDER[19], "starts after the 20th photo");
    assert.ok(calls.list - before <= 2, `${calls.list - before} listings`);
    // a page past the end shows the last one
    assert.equal((await list({ limit: 10, page: 99 })).body.meta.page, 3);
  });

  test("website /photos: 10 a page, the total, page numbers and signed S3 links to the photos", async () => {
    const count = await request(app).get("/api/photos/count");
    assert.equal(count.body.data.total, NAMES.length);
    assert.equal(count.body.data.counting, false);
    assert.ok(count.body.data.counted_at);

    const first = await photos();
    assert.equal(first.status, 200);
    assert.match(first.headers["cache-control"], /public, max-age=30/);
    assert.equal(first.body.data.length, 10);
    assert.deepEqual(first.body.meta, { page: 1, limit: 10, total: 25, total_pages: 3, counting: false, has_next: true });
    assert.deepEqual(first.body.data.map((p) => p.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.ok(first.body.data.every((p) => p.src.startsWith(`https://amrut-durgotsav.s3.ap-south-1.amazonaws.com/${encodeURIComponent(PREFIX)}`)));

    const last = await photos(3);
    assert.deepEqual(last.body.data.map((p) => p.id), [21, 22, 23, 24, 25]);
    assert.equal(last.body.meta.has_next, false);
    assert.deepEqual((await photos(4)).body.data, []);
    assert.deepEqual((await publicPages()).flat(), ORDER);
    for (const bad of ["0", "-1", "abc", "1.5"]) assert.equal((await photos(bad)).status, 400, bad);
  });
});

describe("S3 photo library: remove from the website", () => {
  test("remove: an empty marker, the photo untouched, off the website at once; restore puts it back", async () => {
    const [a, b] = [ORDER[2], ORDER[14]];
    const library = keysIn(PREFIX).map((k) => [k, objects.get(k).etag]);
    const res = await act("website", { ids: [a, b], on_website: false });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.ok.sort(), [a, b].sort());
    assert.equal(objects.get(MARKERS + a).size, 0);
    assert.deepEqual(keysIn(PREFIX).map((k) => [k, objects.get(k).etag]), library, "nothing in Combined_Photos changed");

    assert.equal((await request(app).get("/api/photos/count")).body.data.total, 23);
    const site = await publicPages();
    assert.deepEqual(site.map((p) => p.length), [10, 10, 3]);
    assert.deepEqual(site.flat(), ORDER.filter((n) => n !== a && n !== b));

    const admin = await list({ limit: 50 });
    assert.equal(admin.body.meta.library_total, 25);
    assert.equal(admin.body.meta.removed_total, 2);
    assert.equal(admin.body.meta.website_total, 23);
    assert.deepEqual(admin.body.data.filter((r) => !r.on_website).map((r) => r.name), [a, b]);

    const removed = await list({ set: "removed", limit: 10 });
    assert.equal(removed.body.meta.total, 2);
    assert.deepEqual(removed.body.data.map((r) => r.name), [a, b]);
    assert.ok(removed.body.data.every((r) => r.in_folder === true && r.on_website === false && r.url && r.size_bytes === sizeOf(r.name)));

    const back = await act("website", { ids: [b], on_website: true });
    assert.deepEqual(back.body.data.ok, [b]);
    assert.ok(!objects.has(MARKERS + b));
    assert.equal((await request(app).get("/api/photos/count")).body.data.total, 24);
    assert.ok((await publicPages()).flat().includes(b));

    const gone = await act("website", { ids: ["01-11-2026_Nobody.jpg"], on_website: false });
    assert.match(gone.body.data.failed[0].reason, /No longer in the photo folder/);
    await assertSameAsFreshCount();
  });

  test("pages stay exact around removed photos at every page size", async () => {
    const removed = new Set([ORDER[0], ORDER[3], ORDER[4], ORDER[11], ORDER[24]]);
    await act("website", { ids: [...removed], on_website: false });
    await act("website", { ids: [ORDER[2]], on_website: true });
    const expected = ORDER.filter((n) => !removed.has(n));
    const site = await publicPages();
    assert.deepEqual(site.flat(), expected);
    assert.deepEqual(site.map((p) => p.length), [10, 10]);
    await act("website", { ids: [...removed], on_website: true });
    assert.deepEqual((await publicPages()).flat(), ORDER);
  });
});

describe("S3 photo library: trash keeps the count right without a new count", () => {
  test("trash and restore: the count moves at once, a removed photo stays removed, nothing is overwritten", async () => {
    const [a, x] = [ORDER[6], ORDER[9]];
    await act("website", { ids: [a], on_website: false });
    const trashed = await act("trash", { ids: [a, x] });
    assert.deepEqual(trashed.body.data.ok.sort(), [a, x].sort());
    assert.ok(!objects.has(PREFIX + a) && objects.has(TRASH + a));
    assert.equal(objects.get(TRASH + a).metadata["website-removed"], "1");
    assert.ok(!objects.has(MARKERS + a), "the marker leaves with the photo");
    let meta = (await list({ limit: 10 })).body.meta;
    assert.deepEqual([meta.library_total, meta.removed_total, meta.website_total], [23, 0, 23]);
    assert.deepEqual((await walk({ set: "trash" })).map((r) => r.name).sort(), [a, x].sort());
    await assertSameAsFreshCount();

    // restore: back in the folder; the photo that was removed from the website stays removed
    const restored = await act("restore", { ids: [a, x] });
    assert.deepEqual(restored.body.data.ok.sort(), [a, x].sort());
    assert.ok(objects.has(MARKERS + a) && objects.has(PREFIX + a) && !objects.has(TRASH + a));
    assert.equal(objects.get(PREFIX + a).metadata["website-removed"], undefined);
    meta = (await list({ limit: 10 })).body.meta;
    assert.deepEqual([meta.library_total, meta.removed_total, meta.website_total], [25, 1, 24]);
    assert.ok(!(await publicPages()).flat().includes(a));
    assert.ok((await publicPages()).flat().includes(x));
    await assertSameAsFreshCount(20);
    await act("website", { ids: [a], on_website: true });
  });

  test("never overwrites: restore onto a new file, trash onto a trashed one; a half-done move finishes", async () => {
    const [x, y] = [ORDER[12], ORDER[13]];
    await act("trash", { ids: [x, y] });
    putFake(PREFIX + y, 777);
    const blocked = await act("restore", { ids: [y] });
    assert.match(blocked.body.data.failed[0].reason, /already in the photo folder/);
    assert.equal(objects.get(PREFIX + y).size, 777);
    const again = await act("trash", { ids: [y] });
    assert.match(again.body.data.failed[0].reason, /already in the trash/);

    // copied back to the folder but still in the trash: restoring again finishes the move
    objects.set(PREFIX + x, { ...objects.get(TRASH + x) });
    assert.deepEqual((await act("restore", { ids: [x] })).body.data.ok, [x]);
    assert.ok(!objects.has(TRASH + x));

    // delete forever only ever deletes from the trash
    const deleted = await act("delete", { ids: [y, ORDER[10]] });
    assert.deepEqual(deleted.body.data.ok, [y]);
    assert.match(deleted.body.data.failed[0].reason, /No longer in the trash/);
    assert.ok(objects.has(PREFIX + y) && objects.has(PREFIX + ORDER[10]), "the photo folder is untouched");
    objects.set(PREFIX + y, { ...objects.get(PREFIX + ORDER[10]), size: sizeOf(y) });
    await index.recount();
  });

  test("changes made while a count runs are neither lost nor counted twice", async () => {
    let open;
    countListings = 0;
    gate = { at: 2, open: new Promise((resolve) => { open = resolve; }) };
    const counting = index.recount();
    await new Promise((resolve) => setTimeout(resolve, 20)); // the count has read its first listing and waits
    assert.equal(countListings, 2, "the count is held at its second listing");
    assert.equal(index.countStatus().scanned, 6, "it has read six photos so far");
    const [early, late] = [ORDER[0], ORDER.at(-1)];
    assert.deepEqual((await act("trash", { ids: [early, late] })).body.data.ok.sort(), [early, late].sort());
    open();
    await counting;
    gate = null;
    assert.equal((await list({ limit: 10 })).body.meta.library_total, 23);
    await assertSameAsFreshCount();
    await act("restore", { ids: [early, late] });
    assert.equal((await list({ limit: 10 })).body.meta.library_total, 25);
    await assertSameAsFreshCount();
  });
});

describe("S3 photo library: search, odd files, failures, rules", () => {
  test("“starts with” search pages with Next cursors and shows the website status", async () => {
    await act("website", { ids: [ORDER[1]], on_website: false });
    const rows = await walk({ q: "01-11-2026_Person1", limit: 10 });
    assert.deepEqual(rows.map((r) => r.name), ORDER.filter((n) => n.startsWith("01-11-2026_Person1")));
    assert.ok(rows.every((r) => r.on_website === (r.name !== ORDER[1])));
    assert.equal((await list({ q: "zzz" })).body.data.length, 0);
    await act("website", { ids: [ORDER[1]], on_website: true });
  });

  test("a long run of files that are not photos never makes a page wrong", async () => {
    const extra = (i) => `${PREFIX}01-11-2026_Person05_extra-${String(i).padStart(2, "0")}.txt`;
    for (let i = 0; i < 40; i++) putFake(extra(i), 10);
    const pages = await adminPages(10);
    assert.deepEqual(pages.flatMap((p) => p.data.map((r) => r.name)), ORDER);
    assert.deepEqual((await publicPages()).flat(), ORDER);
    for (let i = 0; i < 40; i++) objects.delete(extra(i));
  });

  test("S3 failures: a failed listing says so; an unanswered check leaves the page usable", async () => {
    faults.list = 1;
    const failed = await list({ limit: 10, page: 2 });
    assert.equal(failed.status, 502);
    assert.match(JSON.stringify(failed.body), /S3 did not respond/);

    await act("website", { ids: [ORDER[5], ORDER[8]], on_website: false });
    faults.head = 1;
    const removed = await list({ set: "removed", limit: 10 });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.data.filter((r) => r.in_folder === null).length, 1);

    faults.head = 1;
    const partial = await act("website", { ids: [ORDER[15], ORDER[16]], on_website: false });
    assert.equal(partial.body.data.ok.length, 1);
    assert.match(partial.body.data.failed[0].reason, /S3 did not respond/);
    await act("website", { ids: [ORDER[5], ORDER[8], ORDER[15], ORDER[16]], on_website: true });
  });

  test("names are checked: only photo file names inside the folder, at most 200 at a time", async () => {
    for (const bad of ["../Combined_Photos/x.jpg", "/abs.jpg", "a/./b.jpg", "notes.txt", "x.jpg\u0000", ""]) {
      assert.equal((await act("trash", { ids: [bad] })).status, 400, JSON.stringify(bad));
      assert.equal((await act("website", { ids: [bad], on_website: false })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await act("trash", { ids: [] })).status, 400);
    assert.equal((await act("delete", { ids: Array.from({ length: 201 }, (_, i) => `p${i}.jpg`) })).status, 400);
    assert.equal((await list({ set: "website" })).status, 400, "the earlier website-copies tab is gone");
    assert.equal((await list({ page: 0 })).status, 400);
  });

  test("nothing about the photos is stored in the database; actions are audited", async () => {
    const { rows } = await pool.query("SELECT to_regclass('s3_photos') AS a, to_regclass('s3_library_sync') AS b");
    assert.deepEqual(rows[0], { a: null, b: null });
    await new Promise((r) => setTimeout(r, 200)); // audit entries are written after the response
    const audit = await pool.query("SELECT action, meta FROM audit_logs WHERE entity = 's3_photo' ORDER BY id");
    assert.ok(audit.rows.some((r) => r.action === "s3_photo_hide" && r.meta.count === 2));
    assert.ok(audit.rows.some((r) => r.action === "s3_photo_show"));
    assert.ok(audit.rows.some((r) => r.action === "s3_photo_trash"));
    assert.ok(audit.rows.some((r) => r.action === "s3_photo_delete_forever"));
  });

  test("permissions: the Admin role may browse, remove and count but not trash; a Moderator sees nothing", async () => {
    const roles = (await pool.query("SELECT id, slug FROM roles WHERE slug IN ('admin', 'moderator')")).rows;
    const tokens = {};
    for (const r of roles) {
      const email = `${r.slug}-lib@test.local`;
      const created = await request(app).post("/api/admin/admins").set(auth())
        .send({ name: `${r.slug} user`, email, password: "Password12345", role_id: r.id, is_active: true });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      tokens[r.slug] = (await request(app).post("/api/auth/login").send({ email, password: "Password12345" })).body.token;
    }
    assert.equal((await list({}, tokens.moderator)).status, 403);
    const one = (await list({ limit: 10 }, tokens.admin)).body.data[0];
    assert.equal((await act("website", { ids: [one.id], on_website: false }, tokens.admin)).status, 200);
    assert.equal((await act("website", { ids: [one.id], on_website: true }, tokens.admin)).status, 200);
    assert.equal((await act("recount", {}, tokens.admin)).status, 202);
    assert.equal((await act("recount", {}, tokens.moderator)).status, 403);
    assert.equal((await act("trash", { ids: [one.id] }, tokens.admin)).status, 403);
    assert.equal((await request(app).get("/api/admin/s3-library")).status, 401);
    await index.recount();
  });

  test("the count is saved in the website folder and read back at start-up without counting again", async () => {
    const saved = JSON.parse(objects.get(`${WEB}photo-count.json`).body);
    assert.equal(saved.total, NAMES.length);
    assert.equal(saved.prefix, PREFIX);
    assert.ok(saved.checkpoints.length >= Math.floor(NAMES.length / EVERY) - 1);
    assert.ok(!JSON.stringify(saved).includes("Combined_Photos/0"), "names are kept relative to the folder");

    index.resetForTests({ every: EVERY });
    countListings = 0;
    await index.startLibraryIndex();
    assert.equal(countListings, 0, "no new count at start-up");
    const meta = (await list({ limit: 10 })).body.meta;
    assert.equal(meta.counting, false);
    assert.equal(meta.library_total, NAMES.length);
    assert.deepEqual((await publicPages()).flat(), ORDER);
    assert.ok(objects.has(`${WEB}000000017000_0123456789abcdef0123.jpg`), "earlier website copies are left alone");
  });
});

// ---------------------------------------------------------------- website order

const orderAct = (path, body, t) => act(`order/${path}`, body, t);
const savedNames = (l) => JSON.parse(objects.get(ORDER_FILE).body).lists[l].map(([name]) => name);
const removedNow = () => new Set(keysIn(MARKERS).map((k) => k.slice(MARKERS.length)));

// What the website must show: the "first" photos in their order, every other photo by file name, then the "last"
// ones; photos removed from the website or no longer in the folder left out
function expectedSite(first, last) {
  const removed = removedNow();
  const off = (n) => removed.has(n) || !objects.has(PREFIX + n);
  const pinned = new Set([...first, ...last]);
  return [...first.filter((n) => !off(n)), ...ORDER.filter((n) => !pinned.has(n) && !off(n)), ...last.filter((n) => !off(n))];
}

// Every page of the website: each photo once, 10 a page (the last page the rest), numbered 1…N, and the total
async function assertSite(expected) {
  const site = await publicPages();
  assert.deepEqual(site.flat(), expected);
  assert.equal(site.length, Math.max(1, Math.ceil(expected.length / 10)));
  site.forEach((page, i) => assert.equal(page.length, Math.min(10, expected.length - i * 10), `page ${i + 1}`));
  for (let p = 1; p <= site.length; p++) {
    const res = await photos(p);
    assert.deepEqual(res.body.data.map((x) => x.id), res.body.data.map((_, i) => (p - 1) * 10 + i + 1));
  }
  assert.equal((await request(app).get("/api/photos/count")).body.data.total, expected.length);
}

describe("S3 photo library: website order (photos shown first / shown last)", () => {
  let order;
  let library;
  let tokens;
  before(async () => {
    order = await import("../src/modules/s3-library/library.order.js");
    library = new Map(keysIn(PREFIX).map((k) => [k, objects.get(k).etag]));
    tokens = {};
    for (const slug of ["admin", "moderator"]) {
      tokens[slug] = (await request(app).post("/api/auth/login").send({ email: `${slug}-lib@test.local`, password: "Password12345" })).body.token;
    }
  });

  test("with no order chosen the website is in file-name order, as before", async () => {
    assert.ok(!objects.has(ORDER_FILE));
    await assertSite(ORDER);
    const tab = await list({ set: "order", list: "first", limit: 10 });
    assert.equal(tab.status, 200, JSON.stringify(tab.body));
    assert.deepEqual(tab.body.data, []);
    assert.equal(tab.body.meta.total, 0);
    assert.deepEqual(tab.body.meta.order, { first: 0, last: 0, max: 1000, updated_at: null, unreadable: false });
    assert.equal(tab.body.meta.website_page_size, 10);
  });

  test("shown first: the chosen photos open page 1 in the chosen order; every photo still shown once", async () => {
    const chosen = [ORDER[20], ORDER[3], ORDER[15]];
    const res = await orderAct("pin", { ids: chosen, list: "first" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data, { ok: chosen, failed: [] });
    assert.deepEqual(savedNames("first"), chosen);
    const saved = JSON.parse(objects.get(ORDER_FILE).body);
    assert.equal(saved.version, 1);
    assert.equal(saved.prefix, PREFIX);
    assert.ok(!objects.get(ORDER_FILE).body.includes("Combined_Photos/0"), "names are kept relative to the folder");
    await assertSite(expectedSite(chosen, []));

    const tab = await list({ set: "order", list: "first", limit: 10 });
    assert.deepEqual(tab.body.data.map((r) => r.name), chosen);
    assert.deepEqual(tab.body.data.map((r) => r.website_order), chosen.map((_, i) => ({ list: "first", position: i + 1, page: 1 })));
    assert.ok(tab.body.data.every((r) => r.url && r.in_folder === true && r.on_website === true && r.size_bytes === sizeOf(r.name)));
    assert.equal(tab.body.meta.order.first, 3);
    const all = (await adminPages(50)).flatMap((p) => p.data);
    assert.deepEqual(all.map((r) => r.name), ORDER, "the admin list stays in file-name order");
    assert.deepEqual(all.filter((r) => r.website_order).map((r) => r.name).sort(byteOrder), [...chosen].sort(byteOrder));
  });

  test("shown last, positions, moves within and between the lists", async () => {
    let first = [ORDER[20], ORDER[3], ORDER[15]];
    let last = [ORDER[0], ORDER[1]];
    assert.deepEqual((await orderAct("pin", { ids: last, list: "last" })).body.data.ok, last);
    await assertSite(expectedSite(first, last));
    let tab = await list({ set: "order", list: "last", limit: 10 });
    assert.deepEqual(tab.body.data.map((r) => r.website_order), [
      { list: "last", position: 1, page: 3 },
      { list: "last", position: 2, page: 3 },
    ]);

    // at a place: 2 = after the first photo of the list
    await orderAct("pin", { ids: [ORDER[10]], list: "first", position: 2 });
    first = [ORDER[20], ORDER[10], ORDER[3], ORDER[15]];
    assert.deepEqual(savedNames("first"), first);
    // a photo of the other list moves (never in both)
    await orderAct("pin", { ids: [ORDER[0]], list: "first", position: 1 });
    first = [ORDER[0], ...first];
    last = [ORDER[1]];
    assert.deepEqual([savedNames("first"), savedNames("last")], [first, last]);
    await assertSite(expectedSite(first, last));

    // move: one place, a place past the end (= last), the same place (nothing written)
    const moved = await orderAct("move", { id: ORDER[15], list: "first", position: 1 });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(moved.body.data, { name: ORDER[15], list: "first", position: 1 });
    first = [ORDER[15], ORDER[0], ORDER[20], ORDER[10], ORDER[3]];
    assert.deepEqual(savedNames("first"), first);
    assert.equal((await orderAct("move", { id: ORDER[0], list: "first", position: 99 })).body.data.position, 5);
    first = [ORDER[15], ORDER[20], ORDER[10], ORDER[3], ORDER[0]];
    const etag = objects.get(ORDER_FILE).etag;
    await orderAct("move", { id: ORDER[0], list: "first", position: 5 });
    assert.equal(objects.get(ORDER_FILE).etag, etag, "no change, no write");
    assert.equal((await orderAct("move", { id: ORDER[2], list: "first", position: 1 })).status, 404);
    await assertSite(expectedSite(first, last));

    // back to file-name order
    const cleared = await orderAct("unpin", { ids: [ORDER[10], ORDER[2]] });
    assert.deepEqual(cleared.body.data.ok, [ORDER[10]]);
    assert.match(cleared.body.data.failed[0].reason, /Not in the website order/);
    first = first.filter((n) => n !== ORDER[10]);
    await assertSite(expectedSite(first, last));
    tab = await list({ set: "order", list: "first", limit: 10, page: 1 });
    assert.deepEqual(tab.body.data.map((r) => r.name), first);
  });

  test("every page is exact across the borders of the lists, with many photos chosen and removed ones", async () => {
    await orderAct("unpin", { ids: ORDER });
    const first = [ORDER[24], ORDER[2], ORDER[7], ORDER[8], ORDER[9], ORDER[13], ORDER[5], ORDER[17], ORDER[18], ORDER[19], ORDER[11], ORDER[6]];
    const last = [ORDER[4], ORDER[23], ORDER[12], ORDER[14], ORDER[16], ORDER[21], ORDER[22]];
    await orderAct("pin", { ids: first, list: "first" });
    await orderAct("pin", { ids: last, list: "last" });
    await assertSite(expectedSite(first, last));
    // the photos shown on page 2 and page 3 come straight from a direct jump
    const page3 = (await photos(3)).body.data.map((p) => keyOfLink(p.src).slice(PREFIX.length));
    assert.deepEqual(page3, expectedSite(first, last).slice(20));

    // removed photos of either list and of the file-name part
    await act("website", { ids: [ORDER[2], ORDER[21], ORDER[1]], on_website: false });
    await assertSite(expectedSite(first, last));
    const tab = await list({ set: "order", list: "first", limit: 10 });
    const off = tab.body.data.find((r) => r.name === ORDER[2]);
    assert.deepEqual([off.on_website, off.website_order], [false, { list: "first", position: 2, page: null }]);
    assert.equal(tab.body.data.find((r) => r.name === ORDER[7]).website_order.page, 1, "the photos after it move up");

    // pinning a removed photo is refused; restored, a removed photo of a list takes its place again
    const refused = await orderAct("pin", { ids: [ORDER[1]], list: "first" });
    assert.deepEqual(refused.body.data.ok, []);
    assert.match(refused.body.data.failed[0].reason, /Removed from the website/);
    await act("website", { ids: [ORDER[2], ORDER[21], ORDER[1]], on_website: true });
    await assertSite(expectedSite(first, last));
    for (const limit of [10, 20, 50, 100]) {
      assert.deepEqual((await adminPages(limit)).flatMap((p) => p.data.map((r) => r.name)), ORDER, `admin pages of ${limit}`);
    }
  });

  test("trash takes a photo out of the order; one deleted straight from S3 is left out after a count", async () => {
    const first = savedNames("first");
    const last = savedNames("last");
    const trashed = first[0];
    assert.deepEqual((await act("trash", { ids: [trashed] })).body.data.ok, [trashed]);
    assert.ok(!savedNames("first").includes(trashed), "out of the saved order");
    await assertSite(expectedSite(first.slice(1), last));
    assert.deepEqual((await act("restore", { ids: [trashed] })).body.data.ok, [trashed]);
    await assertSite(expectedSite(first.slice(1), last));

    // deleted in the S3 console (not through the admin): a count leaves it out, and pages stay exact
    const gone = first[3];
    const object = objects.get(PREFIX + gone);
    objects.delete(PREFIX + gone);
    await index.recount();
    await assertSite(expectedSite(first.slice(1), last));
    const row = (await list({ set: "order", list: "first", limit: 20 })).body.data.find((r) => r.name === gone);
    assert.deepEqual([row.in_folder, row.website_order.page], [false, null]);
    // uploaded again: back in its place after the next count
    objects.set(PREFIX + gone, object);
    await index.recount();
    await assertSite(expectedSite(first.slice(1), last));
    assert.equal((await list({ set: "order", list: "first", limit: 20 })).body.data.find((r) => r.name === gone).in_folder, true);
  });

  test("while the photos are counted (no total yet), page 1 still opens with the photos shown first", async () => {
    const first = savedNames("first");
    index.resetForTests({ every: EVERY });
    const seen = [];
    for (let p = 1; p < 10; p++) {
      const res = await photos(p);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.meta.total, null);
      seen.push(...res.body.data.map((x) => keyOfLink(x.src).slice(PREFIX.length)));
      if (!res.body.meta.has_next) break;
    }
    // the "last" photos keep their file-name place until the end of the list is known
    assert.deepEqual(seen, expectedSite(first, []));
    await index.recount();
    await assertSite(expectedSite(first, savedNames("last")));
  });

  test("two admins at once, and another server saving in between: no change is lost", async () => {
    const before = savedNames("first");
    const extra = [ORDER[0], ORDER[1], ORDER[3], ORDER[10], ORDER[15]].filter((n) => !before.includes(n) && !savedNames("last").includes(n));
    const results = await Promise.all(extra.map((name) => orderAct("pin", { ids: [name], list: "first" })));
    assert.ok(results.every((r) => r.status === 200 && r.body.data.ok.length === 1), JSON.stringify(results.map((r) => r.body)));
    assert.deepEqual(new Set(savedNames("first")), new Set([...before, ...extra]));

    // another server saves the order between this one's read and write: the write is refused (If-Match) and made
    // again on the newer order
    const other = ORDER[20];
    await orderAct("unpin", { ids: [other] });
    hooks.beforeOrderPut = () => {
      hooks.beforeOrderPut = null;
      const data = JSON.parse(objects.get(ORDER_FILE).body);
      data.lists.last.push([other, Date.now()]);
      putText(ORDER_FILE, JSON.stringify(data));
    };
    const mine = ORDER[22];
    await orderAct("unpin", { ids: [mine] });
    const res = await orderAct("pin", { ids: [mine], list: "first", position: 1 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(savedNames("first")[0], mine);
    assert.equal(savedNames("last").at(-1), other, "the other server's change is kept");
    await assertSite(expectedSite(savedNames("first"), savedNames("last")));

    // someone else keeps saving: after a few tries the admin is asked to try again, and nothing is half-changed
    hooks.beforeOrderPut = () => putText(ORDER_FILE, objects.get(ORDER_FILE).body);
    const busy = await orderAct("move", { id: mine, list: "first", position: 2 });
    hooks.beforeOrderPut = null;
    assert.equal(busy.status, 409);
    assert.match(busy.body.error?.message ?? JSON.stringify(busy.body), /try again/);
    assert.equal(savedNames("first")[0], mine);
  });

  test("an unreadable or odd order file never breaks the website; saving the order again fixes it", async () => {
    const good = objects.get(ORDER_FILE);
    putText(ORDER_FILE, "{not json");
    await order.reload();
    await assertSite(ORDER);
    assert.equal((await list({ limit: 10 })).body.meta.order.unreadable, true);

    putText(ORDER_FILE, JSON.stringify({ version: 1, prefix: "Other_Folder/", lists: { first: [[ORDER[5], 1]], last: [] } }));
    await order.reload();
    await assertSite(ORDER);

    // bad entries are skipped: paths out of the folder, non-photos, duplicates, malformed ones
    putText(ORDER_FILE, JSON.stringify({
      version: 1, prefix: PREFIX,
      lists: { first: [["../x.jpg", 1], ["notes.txt", 1], [ORDER[5], 1], [ORDER[5], 2], "bad", [ORDER[6]], [null, 1]], last: [[ORDER[5], 1], [ORDER[7], 1]], other: [[ORDER[9], 1]] },
    }));
    await order.reload();
    await assertSite(expectedSite([ORDER[5], ORDER[6]], [ORDER[7]]));

    putText(ORDER_FILE, "{not json");
    await order.reload();
    assert.deepEqual((await orderAct("pin", { ids: [ORDER[8]], list: "first" })).body.data.ok, [ORDER[8]]);
    assert.deepEqual(JSON.parse(objects.get(ORDER_FILE).body).lists.first.map(([n]) => n), [ORDER[8]]);
    assert.equal((await list({ limit: 10 })).body.meta.order.unreadable, false);
    await assertSite(expectedSite([ORDER[8]], []));

    // deleted from S3: file-name order
    objects.delete(ORDER_FILE);
    await order.reload();
    await assertSite(ORDER);
    objects.set(ORDER_FILE, good);
    await order.reload();
    await assertSite(expectedSite(savedNames("first"), savedNames("last")));
  });

  test("S3 failures: the website keeps working; a failed save says so and changes nothing", async () => {
    const expected = expectedSite(savedNames("first"), savedNames("last"));
    // the first read of the order fails: file-name order meanwhile, never an error page
    order.resetForTests();
    faults.orderGet = 1;
    const page = await photos(1);
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.data.map((x) => keyOfLink(x.src).slice(PREFIX.length)), ORDER.slice(0, 10));
    await order.reload();
    await assertSite(expected);

    faults.orderPut = 1;
    const body = objects.get(ORDER_FILE).body;
    const failed = await orderAct("pin", { ids: [ORDER[12]], list: "first", position: 1 });
    assert.equal(failed.status, 502);
    assert.match(JSON.stringify(failed.body), /S3 did not respond/);
    assert.equal(objects.get(ORDER_FILE).body, body);
    await assertSite(expected);

    faults.head = 1;
    const partial = await orderAct("pin", { ids: [ORDER[12], ORDER[13]], list: "last" });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.data.ok.length, 1);
    assert.match(partial.body.data.failed[0].reason, /S3 did not respond/);
    await orderAct("unpin", { ids: partial.body.data.ok });
    assert.deepEqual((await orderAct("pin", { ids: ["01-11-2026_Nobody.jpg"], list: "first" })).body.data.failed[0].reason, "No longer in the photo folder");
  });

  test("at most 1,000 photos a list: the rest are refused, moves inside a full list still work", async () => {
    const good = objects.get(ORDER_FILE);
    const filler = Array.from({ length: 1000 }, (_, i) => [`zz-filler-${String(i).padStart(4, "0")}.jpg`, 1]);
    putText(ORDER_FILE, JSON.stringify({ version: 1, prefix: PREFIX, lists: { first: filler, last: [] } }));
    await order.reload();
    const full = await orderAct("pin", { ids: [ORDER[2], filler[5][0]], list: "first", position: 1 });
    assert.equal(full.status, 200);
    assert.match(full.body.data.failed.find((f) => f.name === ORDER[2]).reason, /full/);
    assert.equal((await orderAct("move", { id: filler[999][0], list: "first", position: 1 })).status, 200);
    assert.equal(savedNames("first")[0], filler[999][0]);
    assert.equal(savedNames("first").length, 1000);
    assert.deepEqual((await orderAct("pin", { ids: [ORDER[2]], list: "last" })).body.data.ok, [ORDER[2]]);
    objects.set(ORDER_FILE, good);
    await order.reload();
  });

  test("checked input, permissions, audit, and nothing in the photo folder changed", async () => {
    for (const body of [
      { ids: [ORDER[0]], list: "middle" },
      { ids: [ORDER[0]], list: "first", position: 0 },
      { ids: [ORDER[0]], list: "first", position: -1 },
      { ids: [ORDER[0]], list: "first", position: 1.5 },
      { ids: [ORDER[0]], list: "first", position: "2" },
      { ids: ["../x.jpg"], list: "first" },
      { ids: ["notes.txt"], list: "first" },
      { ids: [], list: "first" },
      { ids: Array.from({ length: 201 }, (_, i) => `p${i}.jpg`), list: "first" },
    ]) assert.equal((await orderAct("pin", body)).status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal((await orderAct("move", { id: ORDER[0], list: "first" })).status, 400);
    assert.equal((await orderAct("move", { id: "../a.jpg", list: "first", position: 1 })).status, 400);
    assert.equal((await orderAct("unpin", { ids: ["a/../b.jpg"] })).status, 400);
    assert.equal((await list({ set: "order", list: "middle" })).status, 400);

    // the Admin role may change the order (write); a Moderator cannot see the library at all
    assert.equal((await orderAct("pin", { ids: [ORDER[9]], list: "last" }, tokens.admin)).status, 200);
    assert.equal((await orderAct("unpin", { ids: [ORDER[9]] }, tokens.admin)).status, 200);
    assert.equal((await orderAct("pin", { ids: [ORDER[9]], list: "last" }, tokens.moderator)).status, 403);
    assert.equal((await request(app).post("/api/admin/s3-library/order/pin").send({ ids: [ORDER[9]], list: "last" })).status, 401);

    await new Promise((r) => setTimeout(r, 200));
    const audit = (await pool.query("SELECT action FROM audit_logs WHERE entity = 's3_photo'")).rows.map((r) => r.action);
    for (const action of ["s3_photo_order_first", "s3_photo_order_last", "s3_photo_order_move", "s3_photo_order_clear"]) {
      assert.ok(audit.includes(action), action);
    }

    // through all of this the photo folder holds the same photos; only the trashed-and-restored one was rewritten
    const now = new Map(keysIn(PREFIX).map((k) => [k, objects.get(k).etag]));
    assert.deepEqual([...now.keys()], [...library.keys()]);
    const rewritten = [...now].filter(([k, etag]) => library.get(k) !== etag).map(([k]) => k);
    assert.ok(rewritten.length <= 1, rewritten.join(", "));
  });

  test("a restart reads the saved order back, without counting again", async () => {
    const expected = expectedSite(savedNames("first"), savedNames("last"));
    index.resetForTests({ every: EVERY });
    countListings = 0;
    await index.startLibraryIndex();
    assert.equal(countListings, 0);
    await assertSite(expected);
  });
});
