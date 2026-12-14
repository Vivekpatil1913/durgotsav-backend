// Read-only, metadata-only check of the S3 photo library against the real bucket, before deployment.
//
//   node --env-file=<the live backend/.env> scripts/s3-library-verify.js [--write-test]
//
// Run it on the server (the instance role gives it S3 access) from a folder holding the NEW code. It does not touch the
// running API or the database, and it never downloads an image:
//   * Every S3 request goes through a guard: only ListObjectsV2, HeadObject and GetObject of the two small JSON files
//     (Website_Photos/photo-count.json, Website_Photos/website-order.json) reach S3. Any other GetObject, and every
//     PutObject, CopyObject and DeleteObject, is stopped before it leaves this process.
//   * The live state (photos removed from the website, the website order) is only read and reported. The checks start
//     from "every photo on the website, file-name order" and keep their own changes in memory here (never written to
//     S3): "Remove from website" with its marker, the website order (photos shown first / last) with its file, so the
//     real data shows exactly what the website would show.
//   * Image links are checked by their form, and by a HEAD request (headers only, no image data) on a signed link.
//   * Nothing is written to disk. File names in the output have their long digit runs (mobile numbers) masked.
//   * --write-test (optional): also writes, reads back and deletes one small text file Website_Photos/__verify/<time>.txt
//     to show that the role may write the website folder (needed for "Remove" markers and the saved count). It does
//     not touch any photo. Leave it out for a strictly read-only run.
//
// It lists the whole photo folder twice (an independent count and the library's own count, side by side): about
// 2 × (files ÷ 1,000) S3 list requests, e.g. ~8,000 for 40 lakh files (about $0.04), and a few minutes.
import { performance } from "node:perf_hooks";

process.env.LOG_LEVEL ??= "warn";
const WRITE_TEST = process.argv.includes("--write-test");

const { ListObjectsV2Command, HeadObjectCommand, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = await import("@aws-sdk/client-s3");
const { env } = await import("../src/config/env.js");
const storage = await import("../src/modules/s3-library/library.storage.js");
const index = await import("../src/modules/s3-library/library.index.js");
const library = await import("../src/modules/s3-library/library.service.js");
const { publicPhotosRouter } = await import("../src/modules/s3-library/library.routes.js");
const { errorHandler } = await import("../src/middleware/error.js");
const express = (await import("express")).default;

// ---------------------------------------------------------------- output

const results = [];
const mask = (s) => String(s).replace(/\d{6,}/g, (m) => `${m.slice(0, 2)}${"•".repeat(m.length - 4)}${m.slice(-2)}`);
const fmt = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString("en-IN"));
const ms = (t) => `${Math.round(t)} ms`;
function record(status, area, check, detail = "") {
  results.push({ status, area, check, detail });
  console.log(`${status.padEnd(10)} ${area.padEnd(14)} ${check}${detail ? ` — ${detail}` : ""}`);
}
const pass = (a, c, d) => record("PASS", a, c, d);
const fail = (a, c, d) => record("FAIL", a, c, d);
const info = (a, c, d) => record("INFO", a, c, d);
const untested = (a, c, d) => record("NOT TESTED", a, c, d);
const check = (ok, a, c, d) => (ok ? pass(a, c, d) : fail(a, c, d));
const progress = (text) => process.stderr.write(`  … ${text}\n`);

// ---------------------------------------------------------------- the read-only guard around S3

const bucket = env.AWS_S3_BUCKET_NAME;
const LIB = storage.libraryPrefix();
const WEB = storage.websitePrefix();
const TRASH = storage.trashPrefix();
const REMOVED = `${WEB}removed/`;
const COUNT_FILE = `${WEB}photo-count.json`;
const ORDER_FILE = `${WEB}website-order.json`;
const VERIFY_PREFIX = `${WEB}__verify/`;

const real = { send: storage.libraryTransport.send, presign: storage.libraryTransport.presign };
const calls = { list: 0, head: 0, getJson: 0, writeTest: 0 };
const kept = []; // what the code asked to write or delete, kept here instead
const overlay = new Set(); // "removed" markers, in memory only
const orderOverlay = { body: null, etag: null, seq: 0 }; // the website order file, in memory only (null: none)
const refused = () => Object.assign(new Error("PreconditionFailed"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } });
let failNextList = false; // to see how a failing S3 request is answered (the next listing of the photos folder)
let allowWriteTest = false;
let server = null;

const byteSort = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

storage.libraryTransport.send = async (command, options) => {
  const name = command.constructor.name;
  const input = command.input ?? {};
  if (name === "ListObjectsV2Command") {
    if (failNextList && input.Prefix === LIB) {
      failNextList = false;
      throw Object.assign(new Error("Simulated S3 failure (verification)"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } });
    }
    // The live markers are left out (counted in section 1): the checks start from "every photo on the website"
    if (input.Prefix === REMOVED) {
      const keys = [...overlay].filter((key) => !input.StartAfter || byteSort(key, input.StartAfter) > 0).sort(byteSort);
      return { Contents: keys.map((Key) => ({ Key, Size: 0, LastModified: new Date(), ETag: '"overlay"' })), IsTruncated: false };
    }
    calls.list += 1;
    return real.send(command, options);
  }
  if (name === "HeadObjectCommand") {
    calls.head += 1;
    if (overlay.has(input.Key)) return { ContentLength: 0, ETag: '"overlay"', LastModified: new Date(), Metadata: {} };
    return real.send(command, options);
  }
  if (name === "GetObjectCommand" && input.Key === ORDER_FILE) {
    if (orderOverlay.body === null) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
    return { ETag: orderOverlay.etag, Body: { transformToString: async () => orderOverlay.body } };
  }
  if (name === "PutObjectCommand" && input.Key === ORDER_FILE) {
    // the same conditional-write rules as S3
    if (input.IfNoneMatch === "*" && orderOverlay.body !== null) throw refused();
    if (input.IfMatch && input.IfMatch !== orderOverlay.etag) throw refused();
    orderOverlay.body = String(input.Body ?? "");
    orderOverlay.etag = `"overlay-${(orderOverlay.seq += 1)}"`;
    kept.push({ action: `PutObject website-order.json, ${fmt(Buffer.byteLength(orderOverlay.body))} bytes (kept in memory)`, key: input.Key });
    return { ETag: orderOverlay.etag };
  }
  if (name === "GetObjectCommand") {
    if (input.Key === COUNT_FILE || (allowWriteTest && input.Key?.startsWith(VERIFY_PREFIX))) {
      calls.getJson += 1;
      return real.send(command, options);
    }
    kept.push({ action: "GetObject (blocked: would read object data)", key: input.Key });
    throw new Error(`Blocked by the read-only check: GetObject ${input.Key}`);
  }
  if (name === "PutObjectCommand" && input.Key?.startsWith(REMOVED)) {
    overlay.add(input.Key);
    kept.push({ action: "PutObject marker (kept in memory)", key: input.Key });
    return {};
  }
  if (name === "PutObjectCommand" && input.Key === COUNT_FILE) {
    kept.push({ action: `PutObject photo-count.json, ${fmt(Buffer.byteLength(String(input.Body ?? "")))} bytes (not written)`, key: input.Key });
    return {};
  }
  if (name === "DeleteObjectCommand" && input.Key?.startsWith(REMOVED)) {
    overlay.delete(input.Key);
    kept.push({ action: "DeleteObject marker (in memory)", key: input.Key });
    return {};
  }
  if (allowWriteTest && input.Key?.startsWith(VERIFY_PREFIX) && (name === "PutObjectCommand" || name === "DeleteObjectCommand")) {
    calls.writeTest += 1;
    return real.send(command, options);
  }
  kept.push({ action: `${name} (blocked)`, key: input.Key ?? input.CopySource });
  throw new Error(`Blocked by the read-only check: ${name}`);
};

// ---------------------------------------------------------------- helpers

const keyOfSignedUrl = (src) => {
  const url = new URL(src);
  const path = decodeURIComponent(url.pathname);
  const at = path.indexOf(LIB);
  return at < 0 ? null : path.slice(at);
};
const nameOf = (key) => key.slice(LIB.length);
const IMAGE = /\.(jpe?g|png|webp|gif|avif)$/i; // written out here on purpose: the website shows these
const ceilDiv = (a, b) => (a === 0 ? 1 : Math.ceil(a / b));
async function timed(fn) {
  const before = calls.list;
  const t = performance.now();
  const value = await fn();
  return { value, time: performance.now() - t, lists: calls.list - before };
}

// ---------------------------------------------------------------- 0. set-up

console.log("S3 photo library — read-only verification against the real bucket");
console.log(`Bucket ${bucket || "(not set)"} · region ${env.AWS_REGION || "(default)"} · photos s3://${bucket}/${LIB} · website ${WEB} · trash ${TRASH}`);
console.log(`Mode: ${WRITE_TEST ? "read-only + one small text-file write test in the website folder" : "strictly read-only"} · no image is downloaded\n`);
if (!storage.libraryEnabled()) {
  fail("setup", "S3_LIBRARY_PREFIX and AWS_S3_BUCKET_NAME are set", "the library is off in this .env");
  process.exit(1);
}

// ---------------------------------------------------------------- 1. permissions

for (const [label, prefix] of [["photos folder", LIB], ["trash folder", TRASH], ["website folder", WEB]]) {
  try {
    const out = await real.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 5 }));
    calls.list += 1;
    pass("permissions", `s3:ListBucket on ${prefix}`, `${(out.Contents ?? []).length ? "has files" : "empty"} (${label})`);
  } catch (err) {
    fail("permissions", `s3:ListBucket on ${prefix}`, `${err.name}: ${err.message}`);
  }
}
try {
  const text = await storage.getSmallObjectText(COUNT_FILE);
  pass("permissions", `s3:GetObject on ${COUNT_FILE}`, text === null ? "file not there yet (expected before the first deploy)" : `saved count present, ${fmt(text.length)} bytes`);
} catch (err) {
  fail("permissions", `s3:GetObject on ${COUNT_FILE}`, err.message);
}
// The live state, read only: photos removed from the website, and the website order
try {
  let markers = 0;
  let startAfter;
  for (;;) {
    const out = await real.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: REMOVED, MaxKeys: 1000, ...(startAfter ? { StartAfter: startAfter } : {}) }));
    calls.list += 1;
    markers += (out.Contents ?? []).length;
    if (!out.IsTruncated || !out.Contents?.length) break;
    startAfter = out.Contents.at(-1).Key;
  }
  info("live", "photos removed from the website now", `${fmt(markers)} marker(s) in ${REMOVED}; read only — the checks below start from every photo on the website`);
} catch (err) {
  fail("permissions", `s3:ListBucket on ${REMOVED}`, `${err.name}: ${err.message}`);
}
try {
  const out = await real.send(new GetObjectCommand({ Bucket: bucket, Key: ORDER_FILE }));
  const text = await out.Body.transformToString();
  calls.getJson += 1;
  let summary;
  try {
    const data = JSON.parse(text);
    summary = `${fmt(data.lists?.first?.length ?? 0)} shown first, ${fmt(data.lists?.last?.length ?? 0)} shown last, saved ${data.updated_at ?? "?"}`;
  } catch {
    summary = "not readable as a website order (the website then shows file-name order)";
  }
  pass("permissions", `s3:GetObject on ${ORDER_FILE}`, `live website order: ${summary}, ${fmt(text.length)} bytes; read only — the checks below use their own order in memory`);
} catch (err) {
  if (storage.isNotFound(err)) pass("permissions", `s3:GetObject on ${ORDER_FILE}`, "no website order saved yet (expected until an admin first places a photo)");
  else fail("permissions", `s3:GetObject on ${ORDER_FILE}`, `${err.name}: ${err.message}`);
}
if (WRITE_TEST) {
  allowWriteTest = true;
  const key = `${VERIFY_PREFIX}${Date.now()}.txt`;
  try {
    await storage.libraryTransport.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: "s3-library-verify", ContentType: "text/plain" }));
    const back = await storage.libraryTransport.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const body = await back.Body.transformToString();
    await storage.libraryTransport.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    check(body === "s3-library-verify", "permissions", "s3:PutObject + s3:DeleteObject in the website folder", `wrote, read back and deleted ${key}`);
  } catch (err) {
    fail("permissions", "s3:PutObject + s3:DeleteObject in the website folder", `${err.name}: ${err.message} (test file ${key})`);
  }
  allowWriteTest = false;
} else {
  untested("permissions", "s3:PutObject / s3:DeleteObject in the website folder", "needed by Remove / Restore and the saved count; run with --write-test to check");
}
untested("permissions", "s3:PutObject / s3:DeleteObject in Combined_Photos/ and the trash", "Move to trash / Restore would move a real photo; covered by the automated tests on a fake bucket only");

// ---------------------------------------------------------------- 2. the count: independent listing vs the library's own

// Keeps the key at every position needed for the page checks: all of the first 50,000 images, 200 around every
// 10,000th, and the last 250. Positions count images only, in S3's order.
const FULL = 50_000;
const keep = (p) => p < FULL || p % 10_000 >= 9_900 || p % 10_000 < 100;
const at = new Map();
const tail = [];
const raw = { keys: 0, images: 0, folders: 0, zeroByte: 0, otherExt: new Map(), bytes: 0, oddChars: 0, longNames: 0, requests: 0, seconds: 0 };

async function independentCount() {
  const t = performance.now();
  let token;
  do {
    const out = await real.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: LIB, MaxKeys: 1000, ContinuationToken: token }));
    raw.requests += 1;
    for (const object of out.Contents ?? []) {
      raw.keys += 1;
      const key = object.Key;
      if (key.endsWith("/")) { raw.folders += 1; continue; }
      if (!IMAGE.test(key)) {
        const ext = (/\.([^./]+)$/.exec(key)?.[1] ?? "(none)").toLowerCase();
        raw.otherExt.set(ext, (raw.otherExt.get(ext) ?? 0) + 1);
        continue;
      }
      if (!(Number(object.Size) > 0)) { raw.zeroByte += 1; continue; }
      const p = raw.images;
      raw.images += 1;
      raw.bytes += Number(object.Size);
      if (/[#?%+&]/.test(key)) raw.oddChars += 1;
      if (Buffer.byteLength(key) > 300) raw.longNames += 1;
      if (keep(p)) at.set(p, key);
      tail.push([p, key]);
      if (tail.length > 250) tail.shift();
      if (raw.images % 250_000 === 0) progress(`independent count: ${fmt(raw.images)} images so far`);
    }
    token = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (token);
  for (const [p, key] of tail) at.set(p, key);
  raw.seconds = (performance.now() - t) / 1000;
}

const memBefore = process.memoryUsage().rss;
const listsBefore = calls.list;
await index.startLibraryIndex();
const libraryStart = performance.now();
const [rawResult, libResult] = await Promise.allSettled([independentCount(), index.recount()]);
const librarySeconds = (performance.now() - libraryStart) / 1000;
if (rawResult.status === "rejected") fail("count", "independent listing of the photos folder", rawResult.reason?.message);
if (libResult.status === "rejected") fail("count", "the library's own count", libResult.reason?.message);
if (rawResult.status === "rejected" || libResult.status === "rejected") finish();

const status = index.countStatus();
info("count", "files in the photos folder", `${fmt(raw.keys)} keys: ${fmt(raw.images)} images, ${fmt(raw.folders)} folder markers, ${fmt(raw.zeroByte)} empty (0-byte) images, ${fmt([...raw.otherExt.values()].reduce((a, b) => a + b, 0))} other files`);
if (raw.otherExt.size) {
  info("count", "files the website does not show (not an image type it serves)", [...raw.otherExt].sort((a, b) => b[1] - a[1]).map(([e, n]) => `.${e}: ${fmt(n)}`).join(", "));
}
info("count", "total size of the images", `${(raw.bytes / 1024 ** 3).toFixed(2)} GB (sizes from the listing; nothing downloaded)`);
check(status.library_total === raw.images, "count", "library total = independent count", `${fmt(status.library_total)} vs ${fmt(raw.images)}`);
check(status.removed_total === 0, "count", "the checks start with every photo on the website (live removals left out, see above)", `${fmt(status.removed_total)} removal markers in memory`);
check(status.website_total === raw.images, "count", "website total = all images", `${fmt(status.website_total)}`);
info("count", "time and S3 requests", `library count ${librarySeconds.toFixed(1)} s with ${fmt(calls.list - listsBefore)} list requests; independent count ${raw.seconds.toFixed(1)} s with ${fmt(raw.requests)} (run side by side)`);
info("count", "memory", `process grew ${((process.memoryUsage().rss - memBefore) / 1024 ** 2).toFixed(0)} MB (most of it this check's own sample of keys)`);
const saveWanted = kept.find((k) => k.key === COUNT_FILE);
info("count", "saved count file", saveWanted ? `${saveWanted.action}; the deployed API writes it` : "not asked for");
if (raw.oddChars) info("count", "file names with # ? % + & characters", `${fmt(raw.oddChars)} (their links are encoded by the S3 signer)`);
if (raw.longNames) info("count", "file names over 300 bytes", `${fmt(raw.longNames)}`);

const total = raw.images;
const expected = (offset, n) => {
  const out = [];
  for (let p = offset; p < Math.min(offset + n, total); p += 1) {
    if (!at.has(p)) return null;
    out.push(at.get(p));
  }
  return out;
};
const sameList = (got, want) => got.length === want.length && got.every((k, i) => k === want[i]);
const firstDiff = (got, want) => {
  const i = got.findIndex((k, j) => k !== want[j]);
  return i < 0 ? `lengths ${got.length} vs ${want.length}` : `position ${i + 1}: got ${mask(nameOf(got[i] ?? ""))}, expected ${mask(nameOf(want[i] ?? ""))}`;
};

// ---------------------------------------------------------------- 3. the website's API (/api/photos)

const app = express();
app.use("/api/photos", publicPhotosRouter);
app.use(errorHandler);
server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}/api/photos`;
const get = async (path) => {
  const t = performance.now();
  const before = calls.list;
  const res = await fetch(base + path);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body, bytes: text.length, cacheControl: res.headers.get("cache-control"), time: performance.now() - t, lists: calls.list - before };
};

const countRes = await get("/count");
check(countRes.status === 200 && countRes.body?.data?.total === total, "website", "GET /api/photos/count", `total ${fmt(countRes.body?.data?.total)}, counting ${countRes.body?.data?.counting}, ${ms(countRes.time)}`);

const publicPages = ceilDiv(total, 10);
const pageNumbers = new Set([1, 2, 100, 101, publicPages - 1, publicPages]);
for (let k = 1; k * 10_000 < total; k += Math.max(1, Math.floor(total / 10_000 / 5))) {
  pageNumbers.add(k * 1_000); // ends on the 10,000·k-th photo
  pageNumbers.add(k * 1_000 + 1);
}
for (let i = 0; i < 6; i += 1) pageNumbers.add(1 + Math.floor(Math.random() * Math.min(publicPages, FULL / 10)));
const shown = new Map();
let timings = [];
for (const page of [...pageNumbers].filter((p) => p >= 1 && p <= publicPages).sort((a, b) => a - b)) {
  const r = await get(`?page=${page}`);
  const data = r.body?.data ?? [];
  const want = expected((page - 1) * 10, 10);
  const keys = data.map((p) => keyOfSignedUrl(p.src));
  const idsOk = data.every((p, i) => p.id === (page - 1) * 10 + i + 1);
  const metaOk = r.body?.meta?.total === total && r.body?.meta?.total_pages === publicPages && r.body?.meta?.limit === 10 && r.body?.meta?.has_next === (page < publicPages);
  const size = page < publicPages ? 10 : total - (publicPages - 1) * 10;
  timings.push(r.time);
  if (!want) { info("website", `page ${fmt(page)}`, "skipped (not in this check's sample)"); continue; }
  const ok = r.status === 200 && data.length === size && idsOk && metaOk && sameList(keys, want);
  check(ok, "website", `page ${fmt(page)} of ${fmt(publicPages)}: ${data.length} photos, the right ones in order`, ok ? `${ms(r.time)}, ${r.lists} S3 list request(s), ${fmt(r.bytes)} bytes` : `status ${r.status}, ${firstDiff(keys, want)}, meta ${JSON.stringify(r.body?.meta)}`);
  shown.set(page, keys);
}
check(timings.length > 0 && Math.max(...timings) < 3000, "website", "every page answered in under 3 s", `slowest ${ms(Math.max(...timings))}, median ${ms(timings.sort((a, b) => a - b)[Math.floor(timings.length / 2)])}`);
const again = await get("?page=1");
check(again.lists === 0, "website", "the same page again within 30 s comes from the cache", `${again.lists} S3 requests, ${ms(again.time)}`);
check(/public, max-age=30/.test(again.cacheControl ?? ""), "website", "Cache-Control header", again.cacheControl ?? "none");
check(again.body?.data?.length === 10, "website", "a page holds 10 photos (never the whole album)", `${again.body?.data?.length} links, ${fmt(again.bytes)} bytes of JSON`);
const past = await get(`?page=${publicPages + 1}`);
check(past.status === 200 && past.body?.data?.length === 0 && past.body?.meta?.has_next === false, "website", "a page past the end is empty", `page ${fmt(publicPages + 1)}`);
for (const bad of ["0", "abc", "-1", "10000001", "1.5"]) {
  const r = await get(`?page=${encodeURIComponent(bad)}`);
  check(r.status === 400, "website", `?page=${bad} is refused`, `status ${r.status}`);
}

// The links: their form only (no download), then a HEAD (headers only) through a signed HEAD link
const sample = again.body?.data ?? [];
const forms = sample.map((p) => new URL(p.src));
const formOk = forms.every((u) => u.protocol === "https:" && (u.hostname.includes(bucket) || u.pathname.startsWith(`/${bucket}/`)) && u.searchParams.get("X-Amz-Expires") === "3600"
  && u.searchParams.get("X-Amz-Signature") && /^image\//.test(u.searchParams.get("response-content-type") ?? ""));
check(formOk, "website", "image links are signed S3 links (1 hour, image content type)", forms[0] ? `${forms[0].hostname}, token ${forms[0].searchParams.has("X-Amz-Security-Token") ? "present (instance role)" : "absent"}` : "no links");
untested("website", "downloading an image through its link", "not done: no-download policy (the HEAD check below uses the same credentials and signing)");
for (const key of [keyOfSignedUrl(sample[0]?.src ?? "https://x/"), keyOfSignedUrl(sample[1]?.src ?? "https://x/")].filter(Boolean)) {
  try {
    const url = await real.presign(new HeadObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 60 });
    const t = performance.now();
    const res = await fetch(url, { method: "HEAD" });
    check(res.status === 200, "website", "a signed link to a photo is accepted by S3 (HEAD, no image data)",
      `${res.status}, ${res.headers.get("content-type")}, ${fmt(res.headers.get("content-length"))} bytes, ${ms(performance.now() - t)} — ${mask(nameOf(key))}`);
  } catch (err) {
    fail("website", "a signed link to a photo is accepted by S3 (HEAD)", err.message);
  }
}

// ---------------------------------------------------------------- 4. the admin list (page sizes, jumps, previous / next)

for (const limit of library.PAGE_SIZES) {
  const pages = ceilDiv(total, limit);
  const first = await timed(() => library.adminList({ page: 1, limit }));
  check(first.value.meta.total === total && first.value.meta.totalPages === pages, "admin", `${limit} per page: total and number of pages`, `${fmt(first.value.meta.total)} images, ${fmt(first.value.meta.totalPages)} pages`);
  const jumps = [1, Math.min(pages, 7), pages];
  for (let k = 1; k * 10_000 < total && jumps.length < 7; k += Math.max(1, Math.floor(total / 10_000 / 3))) {
    jumps.push((k * 10_000) / limit, (k * 10_000) / limit + 1);
  }
  for (const page of [...new Set(jumps)].filter((p) => Number.isInteger(p) && p >= 1 && p <= pages)) {
    const r = await timed(() => library.adminList({ page, limit }));
    const names = r.value.data.map((row) => LIB + row.name);
    const want = expected((page - 1) * limit, limit);
    if (!want) continue;
    const rowsOk = r.value.data.every((row) => row.on_website === true && row.size_bytes > 0 && row.url && row.last_modified);
    const ok = r.value.meta.page === page && sameList(names, want) && rowsOk;
    check(ok, "admin", `jump straight to page ${fmt(page)} of ${fmt(pages)} (${limit} per page)`, ok ? `${ms(r.time)}, ${r.lists} S3 list request(s)` : firstDiff(names, want));
  }
  // Next then Previous: contiguous, and Previous gives back the same page
  const mid = Math.min(pages - 1, Math.max(1, Math.floor(FULL / limit / 2)));
  if (mid >= 1 && mid < pages) {
    const a = await library.adminList({ page: mid, limit });
    const b = await library.adminList({ page: mid + 1, limit });
    const c = await library.adminList({ page: mid, limit });
    const contiguous = byteSort(a.data.at(-1).name, b.data[0].name) < 0 && sameList(a.data.map((r) => r.name), c.data.map((r) => r.name))
      && sameList([...a.data, ...b.data].map((r) => LIB + r.name), expected((mid - 1) * limit, limit * 2) ?? []);
    check(contiguous, "admin", `Next from page ${fmt(mid)} then Previous (${limit} per page)`, "no photo skipped or repeated");
  }
  const beyond = await library.adminList({ page: pages + 5, limit });
  check(beyond.meta.page === pages, "admin", `a page number past the end shows the last page (${limit} per page)`, `asked ${fmt(pages + 5)}, got ${fmt(beyond.meta.page)}`);
}
const removedTab = await library.adminList({ set: "removed", page: 1, limit: 20 });
check(removedTab.meta.total === 0, "admin", "'Removed from website' tab is empty before any removal", `${fmt(removedTab.meta.total)}`);
const trashTab = await timed(() => library.adminList({ set: "trash", limit: 20 }));
pass("admin", "Trash tab lists the trash folder", `${trashTab.value.data.length} on its first page, ${ms(trashTab.time)}`);
const prefix = nameOf(at.get(0)).slice(0, 10);
const search = await timed(() => library.adminList({ q: prefix, limit: 20 }));
check(search.value.data.length > 0 && search.value.data.every((r) => r.name.startsWith(prefix)), "admin", `search "${mask(prefix)}" (file names starting with it)`, `${search.value.data.length} results on the first page, ${ms(search.time)}`);

// ---------------------------------------------------------------- 5. Remove / Restore on the real data (marker in memory)

const victims = [at.get(2), total > 10_010 ? at.get(10_005) : at.get(Math.min(total - 1, 15))].filter(Boolean).map(nameOf);
const headBefore = await Promise.all(victims.map((n) => storage.headObject(LIB + n)));
const removeResult = await library.removeFromWebsite(victims);
check(removeResult.ok.length === victims.length, "remove", `Remove ${victims.length} photos (markers kept in memory, not written to S3)`, victims.map(mask).join(", "));
const afterCount = await get("/count");
check(afterCount.body?.data?.total === total - victims.length, "remove", "website total drops at once", `${fmt(total)} → ${fmt(afterCount.body?.data?.total)}`);
const p1 = await get("?page=1");
const p1Keys = (p1.body?.data ?? []).map((p) => keyOfSignedUrl(p.src));
const wantP1 = expected(0, 11)?.filter((k) => !victims.includes(nameOf(k))).slice(0, 10);
check(wantP1 && sameList(p1Keys, wantP1), "remove", "page 1 no longer shows the removed photo; the next one moves up", wantP1 ? "" : "skipped");
if (victims[1] && total > 10_010) {
  const page = 1001; // positions 10,000-10,009 → 10,001-10,010 after the removals above
  const r = await get(`?page=${page}`);
  const want = expected(10_000, 12)?.filter((k) => !victims.includes(nameOf(k))).slice(1, 11);
  const got = (r.body?.data ?? []).map((p) => keyOfSignedUrl(p.src));
  check(want && sameList(got, want), "remove", `a deep page (${fmt(page)}) skips its removed photo too`, want ? `${r.lists} S3 list request(s)` : "skipped");
}
const adminAfter = await library.adminList({ page: 1, limit: 20 });
const row = adminAfter.data.find((r) => r.name === victims[0]);
check(row && row.on_website === false && adminAfter.meta.removed_total === victims.length, "remove", "admin still lists it, marked Removed; strip shows the removed count", `removed ${adminAfter.meta.removed_total}, on website ${fmt(adminAfter.meta.website_total)}`);
const removedNow = await library.adminList({ set: "removed", page: 1, limit: 20 });
check(removedNow.data.length === victims.length && removedNow.data.every((r) => r.in_folder === true), "remove", "'Removed from website' tab lists them, still in the photos folder", "");
const headAfter = await Promise.all(victims.map((n) => storage.headObject(LIB + n)));
check(headAfter.every((h, i) => h && headBefore[i] && h.etag === headBefore[i].etag && h.size === headBefore[i].size && String(h.lastModified) === String(headBefore[i].lastModified)),
  "remove", "the original photos in S3 are untouched (same ETag, size, date)", "");
const gone = await library.removeFromWebsite(["no-such-photo-for-verification.jpg"]);
check(gone.failed[0]?.reason === "No longer in the photo folder", "remove", "removing a photo that is not in S3 is refused", gone.failed[0]?.reason ?? "");
const restoreResult = await library.restoreToWebsite(victims);
const restoredCount = await get("/count");
const p1Again = await get("?page=1");
check(restoreResult.ok.length === victims.length && restoredCount.body?.data?.total === total && sameList((p1Again.body?.data ?? []).map((p) => keyOfSignedUrl(p.src)), expected(0, 10) ?? []),
  "remove", "Restore to website brings them back at their place", `total ${fmt(restoredCount.body?.data?.total)}`);

// ---------------------------------------------------------------- 5b. Website order on the real data (kept in memory)

const pick = (positions, not = []) => [...new Set(positions)].filter((p) => p >= 0 && p < total && at.has(p) && !not.includes(p));
const firstPos = pick([Math.min(total - 1, 20_000), 7, 1, 12]);
const lastPos = pick([3, total - 2], firstPos);
if (total < 40 || firstPos.length < 2 || lastPos.length < 1) {
  untested("order", "website order on the real data", `too few photos (${fmt(total)})`);
} else {
  let firstKeys = firstPos.map((p) => at.get(p));
  const lastKeys = lastPos.map((p) => at.get(p));
  const pinnedPos = [...firstPos, ...lastPos].sort((a, b) => a - b);
  const middle = total - firstKeys.length - lastKeys.length;
  // The website's i-th photo with this order: the "first" ones, every other photo in file-name order, the "last" ones
  // (null when it is outside this check's sample)
  const orderedAt = (i) => {
    if (i < firstKeys.length) return firstKeys[i];
    if (i >= firstKeys.length + middle) return lastKeys[i - firstKeys.length - middle];
    let pos = i - firstKeys.length;
    for (const p of pinnedPos) if (p <= pos) pos += 1;
    return at.get(pos) ?? null;
  };
  const orderedExpected = (offset, n) => {
    const out = [];
    for (let i = offset; i < Math.min(offset + n, total); i += 1) {
      const key = orderedAt(i);
      if (!key) return null;
      out.push(key);
    }
    return out;
  };
  const checkPages = async (label) => {
    const pages = [1, 2, ...(total > 10_030 ? [1001] : []), publicPages - 1, publicPages].filter((p) => p >= 1 && p <= publicPages);
    for (const page of new Set(pages)) {
      const r = await get(`?page=${page}`);
      const want = orderedExpected((page - 1) * 10, 10);
      const got = (r.body?.data ?? []).map((p) => keyOfSignedUrl(p.src));
      if (!want) { info("order", `page ${fmt(page)}`, "skipped (not in this check's sample)"); continue; }
      const ok = r.status === 200 && sameList(got, want) && r.body?.meta?.total === total;
      check(ok, "order", `${label}: page ${fmt(page)} of ${fmt(publicPages)}`, ok ? `${ms(r.time)}, ${r.lists} S3 list request(s)` : `status ${r.status}, ${firstDiff(got, want)}`);
    }
  };

  const placedFirst = await library.pinToWebsiteOrder(firstKeys.map(nameOf), "first");
  const placedLast = await library.pinToWebsiteOrder(lastKeys.map(nameOf), "last");
  check(placedFirst.ok.length === firstKeys.length && placedLast.ok.length === lastKeys.length, "order",
    `put ${firstKeys.length} photos first (one from position ${fmt(firstPos[0] + 1)}) and ${lastKeys.length} last — order kept in memory, not written to S3`,
    [...placedFirst.failed, ...placedLast.failed].map((f) => `${mask(f.name)}: ${f.reason}`).join("; "));
  const counted = await get("/count");
  check(counted.body?.data?.total === total, "order", "the website total does not change", fmt(counted.body?.data?.total));
  await checkPages("chosen photos first and last");

  const tab = await library.adminList({ set: "order", list: "first", page: 1, limit: 20 });
  check(sameList(tab.data.map((r) => LIB + r.name), firstKeys) && tab.data.every((r, i) => r.website_order?.position === i + 1 && r.website_order?.page === 1 && r.in_folder === true),
    "order", "admin 'Website order' tab lists them in order, on website page 1", `${tab.meta.total} photo(s)`);

  await library.moveInWebsiteOrder(nameOf(firstKeys[2]), "first", 1);
  firstKeys = [firstKeys[2], ...firstKeys.filter((_, i) => i !== 2)];
  await checkPages("after moving place #3 to #1");

  const nobody = await library.pinToWebsiteOrder(["no-such-photo-for-verification.jpg"], "first");
  check(nobody.failed[0]?.reason === "No longer in the photo folder", "order", "placing a photo that is not in S3 is refused", nobody.failed[0]?.reason ?? "");

  const cleared = await library.unpinFromWebsiteOrder([...firstKeys, ...lastKeys].map(nameOf));
  const back = await get("?page=1");
  check(cleared.ok.length === firstKeys.length + lastKeys.length && sameList((back.body?.data ?? []).map((p) => keyOfSignedUrl(p.src)), expected(0, 10) ?? []),
    "order", "back to file-name order: page 1 as before", "");
}

// ---------------------------------------------------------------- 6. error handling

failNextList = true;
console.log("           (the next check fails one S3 request on purpose: an ERROR log line \"S3 request failed … ServiceUnavailable\" is expected)");
const broken = await get(`?page=${Math.min(publicPages, 3)}`);
check(broken.status >= 500 && broken.status < 600 && broken.body?.error, "errors", "an S3 failure is answered with a clear error, not a crash", `status ${broken.status}: ${broken.body?.error?.message ?? ""}`);
const after = await get(`?page=${Math.min(publicPages, 3)}`);
check(after.status === 200, "errors", "the next request works again", `status ${after.status}`);
untested("errors", "S3 refusing access (AccessDenied) on the live role", "not provoked on production; covered by the automated tests");

finish();

function finish() {
  server?.close?.();
  const writes = kept.filter((k) => !/kept in memory|in memory|not written/.test(k.action));
  console.log("\nS3 requests made:", JSON.stringify({ list: calls.list + raw.requests, head: calls.head, get_json_files: calls.getJson, write_test: calls.writeTest }));
  console.log(`Writes asked for by the code and kept here: ${kept.length - writes.length} (${[...new Set(kept.filter((k) => !writes.includes(k)).map((k) => k.action.replace(/,.*$/, "")))].join("; ") || "none"})`);
  console.log(`Requests stopped by the read-only guard: ${writes.length}${writes.length ? ` — ${writes.map((w) => `${w.action} ${mask(w.key ?? "")}`).join("; ")}` : ""}`);
  console.log(`Images downloaded: 0 · written to S3: ${WRITE_TEST ? "only the one test text file, deleted again" : "nothing"}`);
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\n${results.filter((r) => r.status === "PASS").length} passed · ${failed} failed · ${results.filter((r) => r.status === "NOT TESTED").length} not tested · ${results.filter((r) => r.status === "INFO").length} info`);
  process.exit(failed ? 1 : 0);
}
