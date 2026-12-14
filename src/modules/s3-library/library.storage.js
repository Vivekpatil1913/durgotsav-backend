// S3 access for the photo library: listing the library, trash and website folders of AWS_S3_BUCKET_NAME, server-side
// copies and deletes, the small objects of the website folder (removed-photo markers, the photo count), and
// short-lived signed links the browsers load the images from (no image passes through the API).
// Its own client and connection pool, apart from the one registration uploads use (services/s3.service.js).
// Credentials come from the default provider chain (the EC2 instance role).
import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../../config/env.js";
import { operationalError } from "../../services/s3.service.js";

const client = new S3Client({
  region: env.AWS_REGION || "ap-south-1",
  maxAttempts: 3,
  requestHandler: {
    connectionTimeout: 5_000,
    socketTimeout: 30_000,
    requestTimeout: 60_000,
    throwOnRequestTimeout: true,
    httpsAgent: { keepAlive: true, maxSockets: 64 },
  },
});

// Indirection so tests can stub the network calls
export const libraryTransport = {
  send: (command, options) => client.send(command, options),
  presign: (command, options) => getSignedUrl(client, command, options),
};

// The shared S3 error mapping (services/s3.service.js) logs the cause and picks the status; its message for a failed
// request speaks of saving a participant photo, so the library says what actually happened
function failure(err, action, key) {
  const mapped = operationalError(err, action, key);
  if (mapped.code === "S3_UNAVAILABLE") mapped.message = "S3 did not respond. Please try again in a moment";
  return mapped;
}

const bucket = () => env.AWS_S3_BUCKET_NAME;
export const libraryPrefix = () => env.S3_LIBRARY_PREFIX;
export const trashPrefix = () => env.S3_LIBRARY_TRASH_PREFIX;
export const websitePrefix = () => env.S3_LIBRARY_WEBSITE_PREFIX;
export const libraryEnabled = () => Boolean(env.S3_LIBRARY_PREFIX && env.AWS_S3_BUCKET_NAME);

const status = (err) => err?.$metadata?.httpStatusCode;
export const isNotFound = (err) => ["NoSuchKey", "NotFound"].includes(err?.name) || status(err) === 404;

// Images a browser shows. Anything else in the folders (documents, HEIC, folder markers) is left out of the library.
const TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif" };
export const IMAGE_EXTENSIONS = Object.keys(TYPES);
export const extensionOf = (key) => /\.([a-z0-9]+)$/i.exec(key)?.[1]?.toLowerCase() ?? "";

// The Content-Type an image is served with: from its extension, never from the object's own metadata
export const contentTypeOf = (key) => TYPES[extensionOf(key)] ?? "application/octet-stream";

export const isImageKey = (key) => typeof key === "string" && !key.endsWith("/") && key.length <= 1024 && extensionOf(key) in TYPES;
export const isLibraryImage = (object) => Boolean(object?.Key) && isImageKey(object.Key) && Number(object.Size) > 0;

// Up to maxKeys keys under `prefix` after `startAfter` (exclusive), in the order S3 keeps them (UTF-8 byte order)
export async function listKeys(prefix, { startAfter, maxKeys = 1000 } = {}) {
  try {
    const out = await libraryTransport.send(new ListObjectsV2Command({
      Bucket: bucket(), Prefix: prefix, MaxKeys: maxKeys, ...(startAfter ? { StartAfter: startAfter } : {}),
    }));
    return { contents: out.Contents ?? [], truncated: Boolean(out.IsTruncated) };
  } catch (err) {
    throw failure(err, "s3:ListBucket", null);
  }
}

// { size, etag, lastModified, metadata } or null when the object does not exist
export async function headObject(key) {
  try {
    const out = await libraryTransport.send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return { size: Number(out.ContentLength ?? 0), etag: out.ETag ?? null, lastModified: out.LastModified ?? null, metadata: out.Metadata ?? {} };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw failure(err, "s3:GetObject", key);
  }
}

// Server-side copy (no bytes pass through the API). With `metadata`, the copy gets that metadata and the Content-Type
// of its extension instead of the source's. Returns false when the source does not exist.
export async function copyObject(fromKey, toKey, { metadata } = {}) {
  try {
    await libraryTransport.send(new CopyObjectCommand({
      Bucket: bucket(),
      Key: toKey,
      CopySource: `${bucket()}/${fromKey.split("/").map(encodeURIComponent).join("/")}`,
      ...(metadata
        ? { MetadataDirective: "REPLACE", Metadata: metadata, ContentType: contentTypeOf(toKey), CacheControl: "public, max-age=86400" }
        : { MetadataDirective: "COPY" }),
    }));
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw failure(err, "s3:PutObject", toKey);
  }
}

// Another write changed the object first (a conditional write was refused): read it again and retry
export class WriteConflictError extends Error {
  constructor(key) {
    super(`The object ${key} was changed by another write`);
    this.name = "WriteConflictError";
  }
}

// A small object of the website folder (a removed-photo marker, the photo count, the website order): never a photo.
// `ifMatch` (an ETag) writes only over that version; `ifNoneMatch: "*"` only when there is none yet (S3 conditional
// writes). Returns the new ETag.
export async function putSmallObject(key, body, contentType = "text/plain", { ifMatch, ifNoneMatch } = {}) {
  try {
    const out = await libraryTransport.send(new PutObjectCommand({
      Bucket: bucket(), Key: key, Body: body, ContentType: contentType,
      ...(ifMatch ? { IfMatch: ifMatch } : {}),
      ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}),
    }));
    return out?.ETag ?? null;
  } catch (err) {
    // 412: the object is not the version expected; 409: another conditional write to it is in flight
    if ((ifMatch || ifNoneMatch) && (err?.name === "PreconditionFailed" || [409, 412].includes(status(err)))) throw new WriteConflictError(key);
    // If-Match on an object deleted meanwhile: also someone else's change
    if (ifMatch && isNotFound(err)) throw new WriteConflictError(key);
    // A store without conditional writes: written plainly (the server still makes one change at a time)
    if ((ifMatch || ifNoneMatch) && (err?.name === "NotImplemented" || status(err) === 501)) return putSmallObject(key, body, contentType);
    throw failure(err, "s3:PutObject", key);
  }
}

// Its text and ETag, or null when the object does not exist
export async function getSmallObject(key) {
  try {
    const out = await libraryTransport.send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    return { text: await out.Body.transformToString(), etag: out.ETag ?? null };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw failure(err, "s3:GetObject", key);
  }
}

// Its text, or null when the object does not exist
export async function getSmallObjectText(key) {
  return (await getSmallObject(key))?.text ?? null;
}

// Idempotent: S3 answers success for a key that is already gone
export async function deleteObject(key) {
  try {
    await libraryTransport.send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
  } catch (err) {
    if (isNotFound(err)) return;
    throw failure(err, "s3:DeleteObject", key);
  }
}

// A browser's link to one image, straight from S3. Signed at the start of the current 10-minute window, so the same
// image keeps the same URL for that long (the browser cache serves it again when the page is reopened); valid 50-60
// minutes after it was issued.
const WINDOW_MS = 10 * 60_000;
export async function signedImageUrl(key, { visibility = "private" } = {}) {
  const signingDate = new Date(Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS);
  try {
    return await libraryTransport.presign(new GetObjectCommand({
      Bucket: bucket(),
      Key: key,
      ResponseContentType: contentTypeOf(key),
      ResponseCacheControl: `${visibility}, max-age=3000`,
    }), { expiresIn: 3600, signingDate });
  } catch (err) {
    throw failure(err, "s3:GetObject", key);
  }
}
