// S3 photo library (Combined_Photos), read live from S3: name-ordered paging with Next cursors, file-name search,
// website copies (size order, no file names for visitors), trash / restore / delete forever, failures, permissions,
// and nothing about the photos in the database. The S3 transport is an in-memory fake that keeps keys in byte order
// and answers at most 7 keys a listing (so multi-request pages are exercised); live access is checked with
// `npm run s3:check -- --write` on the server.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import request from "supertest";
import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { ADMIN, resetDatabase } from "./helpers.js";

process.env.AWS_REGION = "ap-south-1";
process.env.AWS_S3_BUCKET_NAME = "amrut-durgotsav";
process.env.S3_LIBRARY_PREFIX = "Combined_Photos/";
process.env.S3_LIBRARY_TRASH_PREFIX = "Combined_Photos_Trash/";
process.env.S3_LIBRARY_WEBSITE_PREFIX = "Website_Photos/";
process.env.S3_LIBRARY_SECRET = "test-secret-for-the-s3-photo-library-0123456789";

const PREFIX = "Combined_Photos/";
const TRASH = "Combined_Photos_Trash/";
const WEB = "Website_Photos/";

let app;
let pool;
let token;
const auth = (t = token) => ({ Authorization: `Bearer ${t}` });

// ---- fake S3
const objects = new Map();
const faults = { list: 0, head: 0 };
const calls = { list: 0 };
const awsError = (name, status) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const putFake = (key, size, extra = {}) => objects.set(key, {
  size, etag: `"${Math.random().toString(16).slice(2, 14)}"`, modified: new Date(), metadata: {}, ...extra,
});
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const keysIn = (prefix) => [...objects.keys()].filter((k) => k.startsWith(prefix)).sort(byteOrder);

function fakeSend(cmd) {
  const input = cmd.input;
  if (cmd instanceof ListObjectsV2Command) {
    calls.list += 1;
    if (faults.list > 0) {
      faults.list -= 1;
      throw awsError("InternalError", 500);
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
  if (cmd instanceof DeleteObjectCommand) {
    objects.delete(input.Key);
    return {};
  }
  throw new Error(`unexpected command ${cmd.constructor.name}`);
}

// 23 photos of distinct sizes (1 000 … 23 000 bytes, shuffled against their names), plus things that are not photos
const SIZES = [17, 3, 22, 9, 1, 14, 20, 6, 11, 2, 23, 8, 15, 19, 4, 12, 21, 7, 16, 10, 5, 18, 13];
const nameOf = (i) => `01-11-2026_Person${String(i).padStart(2, "0")}_98765432${String(i).padStart(2, "0")} (1).${i % 3 ? "jpg" : "webp"}`;
const NAMES = SIZES.map((_, i) => nameOf(i + 1));
const sizeOf = (name) => SIZES[NAMES.indexOf(name)] * 1000;

const list = (query, t) => request(app).get("/api/admin/s3-library").query(query).set(auth(t));
const act = (path, body, t) => request(app).post(`/api/admin/s3-library/${path}`).set(auth(t)).send(body);

// Every photo of a list, walking its Next cursors
async function walk(query) {
  const rows = [];
  let afterKey = "";
  for (let i = 0; i < 50; i++) {
    const res = await list({ ...query, after: afterKey });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.data.length <= (query.limit ?? 20));
    rows.push(...res.body.data);
    if (!res.body.meta.next) return rows;
    afterKey = res.body.meta.next;
  }
  throw new Error("too many pages");
}

async function walkPublic() {
  const pages = [];
  let afterKey = "";
  for (let i = 0; i < 20; i++) {
    const res = await request(app).get("/api/photos").query(afterKey ? { after: afterKey } : {});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    pages.push(res.body);
    if (!res.body.meta.next) return pages;
    afterKey = res.body.meta.next;
  }
  throw new Error("too many pages");
}

before(async () => {
  await resetDatabase();
  const storage = await import("../src/modules/s3-library/library.storage.js");
  storage.libraryTransport.send = async (cmd) => fakeSend(cmd);
  storage.libraryTransport.presign = async (cmd, { expiresIn }) => {
    assert.ok(cmd instanceof GetObjectCommand);
    return `https://${cmd.input.Bucket}.s3.ap-south-1.amazonaws.com/${encodeURIComponent(cmd.input.Key)}?X-Amz-Expires=${expiresIn}&X-Amz-Signature=fake`;
  };
  NAMES.forEach((name) => putFake(PREFIX + name, sizeOf(name)));
  putFake(`${PREFIX}notes.txt`, 50);
  putFake(PREFIX, 0); // the folder marker the S3 console creates
  putFake("Other_Folder/elsewhere.jpg", 999);

  app = (await import("../src/app.js")).createApp();
  ({ pool } = await import("../src/db/pool.js"));
  token = (await request(app).post("/api/auth/login").send(ADMIN)).body.token;
});
after(async () => {
  await pool.end();
});

describe("S3 photo library (S3 only)", () => {
  test("the photo folder pages by file name with Next cursors: images only, every photo once", async () => {
    const first = await list({ limit: 4 });
    assert.equal(first.status, 200);
    assert.equal(first.body.data.length, 4);
    assert.equal(first.body.meta.enabled, true);
    assert.equal(first.body.meta.prefix, PREFIX);
    assert.equal(first.body.meta.next, first.body.data[3].name);
    assert.ok(first.body.data[0].url.includes(encodeURIComponent(PREFIX + first.body.data[0].name)));

    const rows = await walk({ limit: 4 });
    assert.deepEqual(rows.map((r) => r.name), [...NAMES].sort(byteOrder));
    assert.deepEqual(rows.map((r) => r.size_bytes), rows.map((r) => sizeOf(r.name)));
    assert.ok(rows.every((r) => r.on_website === false && r.id === r.name));

    // the default page is 20
    const page = await list({});
    assert.equal(page.body.data.length, 20);
    assert.ok(page.body.meta.next);
  });

  test("“starts with” search narrows the list to matching file names", async () => {
    const rows = await walk({ q: "01-11-2026_Person1", limit: 5 });
    assert.deepEqual(rows.map((r) => r.name), NAMES.filter((n) => n.startsWith("01-11-2026_Person1")).sort(byteOrder));
    assert.equal((await list({ q: "zzz" })).body.data.length, 0);
  });

  test("a long run of files that are not photos never makes a page slow or wrong", async () => {
    const extra = (i) => `${PREFIX}01-11-2026_Person05_extra-${String(i).padStart(2, "0")}.txt`;
    for (let i = 0; i < 40; i++) putFake(extra(i), 10);
    const before = calls.list;
    const rows = await walk({ limit: 3 });
    assert.deepEqual(rows.map((r) => r.name), [...NAMES].sort(byteOrder));
    assert.ok(calls.list - before < 40, "pages read the folder in a few listings");
    for (let i = 0; i < 40; i++) objects.delete(extra(i));
  });

  test("show on website: copies named by size and code, listed smallest first on /api/photos, no file names", async () => {
    const chosen = NAMES.slice(0, 5);
    const res = await act("website", { ids: chosen, on_website: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data.ok.sort(), [...chosen].sort());
    assert.equal(res.body.data.failed.length, 0);

    const copies = keysIn(WEB);
    assert.equal(copies.length, 5);
    for (const key of copies) {
      assert.match(key.slice(WEB.length), /^\d{12}_[0-9a-f]{20}\.(jpg|webp)$/);
      assert.ok(objects.get(key).metadata.source, "the encrypted original name travels with the copy");
      assert.ok(!objects.get(key).metadata.source.includes("Person"));
      assert.match(objects.get(key).contentType, /^image\//);
    }
    assert.ok(objects.has(PREFIX + chosen[0]), "the original stays where it is");

    // showing again makes no second copy
    await act("website", { ids: chosen.slice(0, 2), on_website: true });
    assert.equal(keysIn(WEB).length, 5);

    const pages = await walkPublic();
    const photos = pages.flatMap((p) => p.data);
    assert.equal(photos.length, 5);
    const sizes = photos.map((p) => Number(p.id.slice(0, 12)));
    assert.deepEqual(sizes, chosen.map(sizeOf).sort((a, b) => a - b));
    const body = JSON.stringify(pages);
    assert.ok(!/Person|98765432|Combined_Photos/.test(body), "no file name, mobile number or library key reaches visitors");
    assert.ok(photos.every((p) => p.src.startsWith("https://amrut-durgotsav.s3.") && p.src.includes(encodeURIComponent(WEB))));

    // the admin sees which photos are on the website, and their names in the website tab
    const all = await walk({ limit: 10 });
    assert.deepEqual(all.filter((r) => r.on_website).map((r) => r.name).sort(), [...chosen].sort());
    const site = await walk({ set: "website", limit: 2 });
    assert.deepEqual(site.map((r) => r.name).sort(), [...chosen].sort());
    assert.deepEqual(site.map((r) => r.size_bytes), chosen.map(sizeOf).sort((a, b) => a - b));
  });

  test("/api/photos pages 20 at a time in size order and rejects a made-up position", async () => {
    await act("website", { ids: NAMES, on_website: true });
    const pages = await walkPublic();
    assert.deepEqual(pages.map((p) => p.data.length), [20, 3]);
    assert.equal(pages[1].meta.after, pages[0].meta.next);
    const sizes = pages.flatMap((p) => p.data).map((p) => Number(p.id.slice(0, 12)));
    assert.deepEqual(sizes, [...SIZES].sort((a, b) => a - b).map((s) => s * 1000));
    assert.equal((await request(app).get("/api/photos").query({ after: "../Combined_Photos/x.jpg" })).status, 400);
    assert.equal((await request(app).get("/api/photos").query({ after: "01-11-2026_Person01.jpg" })).status, 400);
  });

  test("remove from website, by photo or by website copy, takes it off /api/photos at once", async () => {
    const [a, b] = NAMES;
    const res = await act("website", { ids: [a], on_website: false });
    assert.deepEqual(res.body.data.ok, [a]);
    let ids = (await walkPublic()).flatMap((p) => p.data).map((p) => p.id);
    assert.equal(ids.length, 22);

    const site = await walk({ set: "website", limit: 50 });
    const copyOfB = site.find((r) => r.name === b).id;
    assert.match(copyOfB, /^\d{12}_/);
    const removed = await act("website/remove", { ids: [copyOfB] });
    assert.deepEqual(removed.body.data.ok, [copyOfB]);
    ids = (await walkPublic()).flatMap((p) => p.data).map((p) => p.id);
    assert.equal(ids.length, 21);
    assert.ok(!ids.includes(copyOfB));
    assert.equal((await act("website/remove", { ids: [a] })).status, 400, "the website tab takes website copy names only");
  });

  test("move to trash, restore and delete forever move the S3 objects and never overwrite", async () => {
    const [x, y] = NAMES.slice(2, 4); // both on the website
    const trashed = await act("trash", { ids: [x, y] });
    assert.deepEqual(trashed.body.data.ok.sort(), [x, y].sort());
    assert.ok(!objects.has(PREFIX + x) && objects.has(TRASH + x));
    assert.equal(keysIn(WEB).length, 19, "trashed photos leave the website");
    assert.deepEqual((await walk({ set: "trash" })).map((r) => r.name).sort(), [x, y].sort());
    assert.ok(!(await walk({})).some((r) => r.name === x));

    // restore: back to the photo folder, not to the website
    const restored = await act("restore", { ids: [x] });
    assert.deepEqual(restored.body.data.ok, [x]);
    assert.ok(objects.has(PREFIX + x) && !objects.has(TRASH + x));
    assert.equal((await walk({})).find((r) => r.name === x).on_website, false);

    // a new file of the same name in the folder is never overwritten by a restore
    putFake(PREFIX + y, 777);
    const blocked = await act("restore", { ids: [y] });
    assert.equal(blocked.body.data.ok.length, 0);
    assert.match(blocked.body.data.failed[0].reason, /already in the photo folder/);
    assert.equal(objects.get(PREFIX + y).size, 777);

    // …nor is a trashed one by a later trash of that new file
    const again = await act("trash", { ids: [y] });
    assert.match(again.body.data.failed[0].reason, /already in the trash/);
    assert.ok(objects.has(PREFIX + y) && objects.has(TRASH + y));

    // a move that stopped half-way (copied to the trash, not yet removed) finishes when tried again
    objects.set(TRASH + x, { ...objects.get(PREFIX + x) });
    assert.deepEqual((await act("trash", { ids: [x] })).body.data.ok, [x]);
    assert.ok(!objects.has(PREFIX + x));

    // delete forever only ever deletes from the trash
    const deleted = await act("delete", { ids: [y, NAMES[10]] });
    assert.deepEqual(deleted.body.data.ok, [y]);
    assert.match(deleted.body.data.failed[0].reason, /No longer in the trash/);
    assert.ok(!objects.has(TRASH + y));
    assert.ok(objects.has(PREFIX + y) && objects.has(PREFIX + NAMES[10]), "the photo folder is untouched");
  });

  test("S3 failures: a failed listing says so; an unanswered website check leaves the page usable", async () => {
    faults.list = 1;
    const failed = await list({});
    assert.equal(failed.status, 502);
    assert.match(JSON.stringify(failed.body), /S3 did not respond/);

    faults.head = 3;
    const page = await list({ limit: 5 });
    assert.equal(page.status, 200);
    assert.equal(page.body.data.length, 5);
    assert.equal(page.body.data.filter((r) => r.on_website === null).length, 3);
    faults.head = 0;

    faults.head = 1;
    const partial = await act("website", { ids: NAMES.slice(15, 17), on_website: true });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.data.ok.length, 1);
    assert.match(partial.body.data.failed[0].reason, /S3 did not respond/);
  });

  test("names are checked: only photo file names inside the folder, at most 200 at a time", async () => {
    for (const bad of ["../Combined_Photos/x.jpg", "/abs.jpg", "a/./b.jpg", "notes.txt", "x.jpg\u0000", ""]) {
      assert.equal((await act("trash", { ids: [bad] })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await act("trash", { ids: [] })).status, 400);
    assert.equal((await act("delete", { ids: Array.from({ length: 201 }, (_, i) => `p${i}.jpg`) })).status, 400);
    assert.equal((await list({ set: "hidden" })).status, 400);
  });

  test("nothing about the photos is stored in the database; actions are audited", async () => {
    const { rows } = await pool.query("SELECT to_regclass('s3_photos') AS a, to_regclass('s3_library_sync') AS b");
    assert.deepEqual(rows[0], { a: null, b: null });
    // audit entries are written after the response: give them a moment
    await new Promise((r) => setTimeout(r, 200));
    const audit = await pool.query("SELECT action, meta FROM audit_logs WHERE entity = 's3_photo' ORDER BY id");
    assert.ok(audit.rows.some((r) => r.action === "s3_photo_trash" && r.meta.count === 2));
    assert.ok(audit.rows.some((r) => r.action === "s3_photo_delete_forever"));
  });

  test("permissions: the Admin role may browse and publish but not trash; a Moderator sees nothing", async () => {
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
    const one = (await list({ limit: 1 }, tokens.admin)).body.data[0];
    assert.equal((await act("website", { ids: [one.id], on_website: true }, tokens.admin)).status, 200);
    assert.equal((await act("trash", { ids: [one.id] }, tokens.admin)).status, 403);
    assert.equal((await request(app).get("/api/admin/s3-library")).status, 401);
  });
});

describe("website copy names", () => {
  test("same photo → same code; the original name decrypts only with the secret", async () => {
    const codes = await import("../src/modules/s3-library/library.codes.js");
    const a = codes.websiteNameFor("01-11-2026_A_9876543210.jpg", 4821);
    assert.equal(a, codes.websiteNameFor("01-11-2026_A_9876543210.jpg", 4821));
    assert.notEqual(a, codes.websiteNameFor("01-11-2026_B_9876543210.jpg", 4821));
    assert.match(a, codes.WEBSITE_NAME_RE);
    assert.ok(a.startsWith("000000004821_"));
    const sealed = codes.encryptName("01-11-2026_A_9876543210.jpg");
    assert.equal(codes.decryptName(sealed), "01-11-2026_A_9876543210.jpg");
    assert.equal(codes.decryptName(`${sealed.slice(0, -2)}AA`), null);
    assert.equal(codes.decryptName(undefined), null);
  });
});
