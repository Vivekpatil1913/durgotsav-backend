// Names of the website copies. "Show on website" copies a photo to the website folder as
//   <size in bytes, 12 digits>_<code>.<ext>        e.g. 000000482113_9f2c4e7a1b0d36c58e21.jpg
// - S3 lists keys in byte order, so the zero-padded size makes the website's own listing smallest first, with no index;
// - the code is an HMAC of the original file name: the same photo always gets the same copy name (showing it twice
//   makes no second copy, and the admin page can tell which photos are on the website), and a visitor cannot work
//   out the participant name or mobile number the original file name holds;
// - the original file name travels with the copy (S3 metadata "source"), encrypted, for the admin's "On website" tab.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { env } from "../../config/env.js";
import { extensionOf, IMAGE_EXTENSIONS } from "./library.storage.js";

export const WEBSITE_NAME_RE = new RegExp(`^\\d{12}_[0-9a-f]{20}\\.(?:${IMAGE_EXTENSIONS.join("|")})$`);

// Keys derived from S3_LIBRARY_SECRET (outside production it may be empty: then from JWT_SECRET)
let derived = null;
function keys() {
  const secret = env.S3_LIBRARY_SECRET || `jwt-fallback:${env.JWT_SECRET}`;
  if (derived?.secret !== secret) {
    const derive = (label) => Buffer.from(hkdfSync("sha256", secret, "durgotsav-s3-library", label, 32));
    derived = { secret, code: derive("website code v1"), name: derive("original name v1") };
  }
  return derived;
}

// The website copy's name (relative to the website folder) of the library photo `name` of `size` bytes
export function websiteNameFor(name, size) {
  const code = createHmac("sha256", keys().code).update(name).digest("hex").slice(0, 20);
  return `${String(size).padStart(12, "0")}_${code}.${extensionOf(name)}`;
}

// The original name, encrypted for the copy's metadata (AES-256-GCM, base64url). null when too long for S3 metadata.
export function encryptName(name) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys().name, iv);
  const sealed = Buffer.concat([cipher.update(name, "utf8"), cipher.final()]);
  const value = Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
  return value.length <= 1800 ? value : null;
}

// The original name back, or null (no metadata, made with another secret, or altered)
export function decryptName(value) {
  if (typeof value !== "string" || value.length < 40) return null;
  try {
    const raw = Buffer.from(value, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", keys().name, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
