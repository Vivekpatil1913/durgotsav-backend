// S3 photo library (Combined_Photos), read live from S3: every photo is on the website unless an admin removes it (an
// empty marker in the website folder; the photo itself is never touched), the count and page map (numbered pages of
// any size, direct jumps, one or two listings a page), the public /photos pages (10 a page, with the total), trash /
// restore / delete forever keeping the count right without a new count, failures, permissions, and nothing about the
// photos in the database. The S3 transport is an in-memory fake that keeps keys in byte order and answers at most 7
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
const EVERY = 4; // the page map notes every 4th photo here (every 1,000th in production)

let app;
let pool;
let token;
let index;
const auth = (t = token) => ({ Authorization: `Bearer ${t}` });

// ---- fake S3
const objects = new Map();
const faults = { list: 0, head: 0 };
const calls = { list: 0, starts: [] };
let gate = null; // { at: n, open: Promise } holds the n-th listing of a count until opened
let countListings = 0;
const awsError = (name, status) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const putFake = (key, size, extra = {}) => objects.set(key, {
  size, etag: `"${Math.random().toString(16).slice(2, 14)}"`, modified: new Date(), metadata: {}, ...extra,
});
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
    const body = String(input.Body ?? "");
    objects.set(input.Key, { size: Buffer.byteLength(body), etag: `"${Date.now()}"`, modified: new Date(), metadata: {}, body, contentType: input.ContentType });
    return {};
  }
  if (cmd instanceof GetObjectCommand) {
    const object = objects.get(input.Key);
    if (!object) throw awsError("NoSuchKey", 404);
    return { Body: { transformToString: async () => object.body ?? "" } };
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
