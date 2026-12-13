import "dotenv/config";
import { z } from "zod";

const bool = z
  .string()
  .optional()
  .transform((v) => v === "true");

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(4100),
  API_URL: z.string().url().default("http://localhost:4100"),
  SITE_URL: z.string().url().default("http://localhost:5173"),
  CORS_ORIGINS: z.string().default("http://localhost:5173,http://localhost:5174"),

  DB_HOST: z.string().default("localhost"),
  DB_PORT: z.coerce.number().default(5432),
  DB_USER: z.string().default("postgres"),
  DB_PASSWORD: z.string().default(""),
  DB_NAME: z.string().default("durgotsav_2026"),
  DB_POOL_MAX: z.coerce.number().default(10),
  DB_SSL: bool,
  // Separate connections for admin analytics (dashboard and district/city statistics), so slow whole-table reports
  // never take the connections registrations and downloads need. Keep instances × (DB_POOL_MAX + this) under
  // PostgreSQL's max_connections.
  DB_REPORT_POOL_MAX: z.coerce.number().int().min(1).max(10).default(2),

  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_EXPIRES_IN: z.string().default("8h"),

  ALBUM_PAGE_SIZE: z.coerce.number().int().min(1).max(100).default(20),
  UPLOAD_MAX_MB: z.coerce.number().min(1).max(25).default(20),
  REGISTRATION_FORCE_OPEN: bool,
  // Registrations processed at the same time per API process (photo in memory + image work); more wait in a queue of
  // REGISTRATION_QUEUE, beyond which the API answers 503 "try again" instead of running out of memory
  REGISTRATION_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  REGISTRATION_QUEUE: z.coerce.number().int().min(0).max(5000).default(200),
  // Shivdurg Bhushan award: true = accept nominations regardless of the configured window (local testing only)
  AWARD_FORCE_OPEN: bool,
  // Award evidence files: "local" (storage/award-documents) or "s3" (AWS_S3_BUCKET_NAME, prefix shivdurg-bhushan/)
  AWARD_DOCUMENT_STORAGE: z.enum(["s3", "local"]).default("local"),

  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_SECURE: bool,
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASSWORD: z.string().optional().default(""),
  MAIL_FROM: z.string().optional().default(""),
  CONTACT_NOTIFY_EMAIL: z.string().optional().default(""),

  // Certificate emails go through a queue (certificate_email_jobs). "embedded": the API process also runs the
  // delivery worker. "off": a separate `npm run certificates:worker` process does it (recommended in production).
  CERTIFICATE_WORKER: z.enum(["embedded", "off"]).default("embedded"),
  // Certificates rendered and emailed at the same time per worker process (also the SMTP connection pool size)
  CERTIFICATE_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(4),
  // Emails per minute per worker process; 0 = no limit. Keep it under the SMTP provider's sending quota.
  CERTIFICATE_EMAIL_RATE_PER_MINUTE: z.coerce.number().int().min(0).default(0),
  // Attempts per email before it is marked failed (retries back off: 1, 5, 15, 60, 180 … minutes)
  CERTIFICATE_EMAIL_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),

  // "log" writes the SMS to the server log only. "http" calls an SMS gateway: SMS_HTTP_URL with {phone} (10 digits)
  // and {message} filled in, URL-encoded (most Indian gateways accept the DLT template id and API key in the URL).
  SMS_DRIVER: z.enum(["log", "http"]).default("log"),
  SMS_HTTP_URL: z.string().trim().default(""),
  SMS_HTTP_METHOD: z.enum(["GET", "POST"]).default("GET"),
  // SMS go through a queue (sms_messages) sent by the same worker processes as certificate emails (CERTIFICATE_WORKER).
  // Messages per minute per worker process; 0 = no limit. Keep it under the gateway's throughput.
  SMS_RATE_PER_MINUTE: z.coerce.number().int().min(0).default(0),
  // Attempts per SMS before it is marked failed (retries back off: 1, 5, 15, 60 … minutes)
  SMS_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),

  // "I am not a robot" check on the registration form and the mobile certificate lookup (SRS §3): Google reCAPTCHA v2
  // (checkbox) or Cloudflare Turnstile. Outside production, empty keys fall back to the provider's public test keys
  // (the widget shows, every check passes). "dummy": the website draws its own look-alike checkbox and any tick passes —
  // no provider, no keys, and no protection against scripted submissions (the rate limits and the upload queue still
  // apply). "off" only for automated tests.
  CAPTCHA_PROVIDER: z.enum(["recaptcha", "turnstile", "dummy", "off"]).default("recaptcha"),
  CAPTCHA_SITE_KEY: z.string().trim().default(""),
  CAPTCHA_SECRET_KEY: z.string().trim().default(""),

  // Bulk registration import (Admin → Registrations → Import Excel). Rows are processed in batches of IMPORT_BATCH_SIZE
  // (one bulk insert + one transaction each); IMPORT_PHOTO_CONCURRENCY photos are downloaded / resized at once.
  IMPORT_BATCH_SIZE: z.coerce.number().int().min(10).max(5000).default(500),
  IMPORT_PHOTO_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  // Largest sheet (.xlsx / .csv) and photo archive (.zip) accepted, in MB (nginx client_max_body_size must allow them)
  IMPORT_SHEET_MAX_MB: z.coerce.number().int().min(1).max(1024).default(200),
  IMPORT_ZIP_MAX_MB: z.coerce.number().int().min(1).max(20480).default(2048),
  // Photo URLs that resolve to private / loopback / link-local addresses are refused (no reaching the EC2 metadata
  // service or internal hosts from a sheet). true only for local testing.
  IMPORT_ALLOW_PRIVATE_PHOTO_URLS: bool,

  // Participant originals, their display copies and thumbnails: "s3" (private bucket, EC2 instance role) or "local"
  // (storage/originals and uploads/ of this one machine, dev/tests)
  PARTICIPANT_IMAGE_STORAGE: z.enum(["s3", "local"]).default("local"),
  AWS_REGION: z.string().trim().default("ap-south-1"),
  AWS_S3_BUCKET_NAME: z.string().trim().default(""),
  AWS_S3_PRESIGNED_URL_EXPIRY_SECONDS: z.coerce.number().int().min(60).max(3600).default(300),

  // S3 photo library (Admin → S3 Photo Library, website /photos), read live from S3: nothing about the photos is kept
  // in the database or on the server. Three folders of AWS_S3_BUCKET_NAME, each ending in "/", none inside another.
  // Empty S3_LIBRARY_PREFIX = feature off.
  // The photos (e.g. Combined_Photos/): admins browse them, show them on the website and move them to trash
  S3_LIBRARY_PREFIX: z.string().trim().default(""),
  // Where "Move to trash" puts a photo (restorable)
  S3_LIBRARY_TRASH_PREFIX: z.string().trim().default("Combined_Photos_Trash/"),
  // "Show on website" copies the photo here, under a name made of its size and a code (no participant name or mobile
  // number), so S3 lists the website's photos smallest first and visitors never see the original file name
  S3_LIBRARY_WEBSITE_PREFIX: z.string().trim().default("Website_Photos/"),
  // Makes the website copies' codes (and encrypts the original file name kept with each copy). Set it once, at least
  // 32 random characters, and never change it: with a new secret the admin page no longer recognises the copies made
  // before. Required in production when S3_LIBRARY_PREFIX is set; elsewhere it falls back to one derived from JWT_SECRET.
  S3_LIBRARY_SECRET: z.string().trim().default(""),
}).superRefine((v, ctx) => {
  if (v.S3_LIBRARY_PREFIX) {
    const prefix = /^[^/].*\/$/;
    const folders = [
      ["S3_LIBRARY_PREFIX", "Combined_Photos/"],
      ["S3_LIBRARY_TRASH_PREFIX", "Combined_Photos_Trash/"],
      ["S3_LIBRARY_WEBSITE_PREFIX", "Website_Photos/"],
    ];
    const valid = folders.filter(([name, example]) => {
      if (prefix.test(v[name])) return true;
      ctx.addIssue({ code: "custom", path: [name], message: `A folder such as "${example}" (no leading "/", ending in "/")` });
      return false;
    });
    for (const [a] of valid) {
      for (const [b] of valid) {
        if (a !== b && v[b].startsWith(v[a])) {
          ctx.addIssue({ code: "custom", path: [b], message: `${b} must be outside ${a} (the library, trash and website folders are separate)` });
        }
      }
    }
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v.AWS_S3_BUCKET_NAME)) {
      ctx.addIssue({ code: "custom", path: ["AWS_S3_BUCKET_NAME"], message: "A valid bucket name is required when S3_LIBRARY_PREFIX is set" });
    }
    if (v.S3_LIBRARY_SECRET ? v.S3_LIBRARY_SECRET.length < 32 : v.NODE_ENV === "production") {
      ctx.addIssue({ code: "custom", path: ["S3_LIBRARY_SECRET"], message: "At least 32 random characters, set once and never changed (required in production when S3_LIBRARY_PREFIX is set)" });
    }
  }
  if (v.SMS_DRIVER === "http" && !(/^https?:\/\//.test(v.SMS_HTTP_URL) && v.SMS_HTTP_URL.includes("{phone}") && v.SMS_HTTP_URL.includes("{message}"))) {
    ctx.addIssue({ code: "custom", path: ["SMS_HTTP_URL"], message: "An http(s) URL containing {phone} and {message} is required when SMS_DRIVER=http" });
  }
  // Google / Cloudflare need the site's own keys in production (their test keys only work in development)
  if (v.NODE_ENV === "production" && ["recaptcha", "turnstile"].includes(v.CAPTCHA_PROVIDER) && !(v.CAPTCHA_SITE_KEY && v.CAPTCHA_SECRET_KEY)) {
    ctx.addIssue({ code: "custom", path: ["CAPTCHA_SECRET_KEY"], message: "CAPTCHA_SITE_KEY and CAPTCHA_SECRET_KEY are required in production (or CAPTCHA_PROVIDER=dummy)" });
  }
  if (v.PARTICIPANT_IMAGE_STORAGE !== "s3" && v.AWARD_DOCUMENT_STORAGE !== "s3") return;
  if (!v.AWS_REGION) ctx.addIssue({ code: "custom", path: ["AWS_REGION"], message: "Required when S3 storage is enabled" });
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v.AWS_S3_BUCKET_NAME)) {
    ctx.addIssue({ code: "custom", path: ["AWS_S3_BUCKET_NAME"], message: "A valid bucket name is required when S3 storage is enabled" });
  }
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
  console.error(`Invalid environment configuration:\n${issues}\nSee backend/.env.example`);
  process.exit(1);
}

// Published test keys: the widget is shown and every token passes verification. Never used in production (see above).
const CAPTCHA_TEST_KEYS = {
  recaptcha: ["6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI", "6LeIxAcTAAAAAGG-vFI1TnRWxMZNFuojJ4WifJWe"],
  turnstile: ["1x00000000000000000000AA", "1x0000000000000000000000000000000AA"],
};
if (parsed.data.CAPTCHA_PROVIDER in CAPTCHA_TEST_KEYS && !(parsed.data.CAPTCHA_SITE_KEY && parsed.data.CAPTCHA_SECRET_KEY)) {
  [parsed.data.CAPTCHA_SITE_KEY, parsed.data.CAPTCHA_SECRET_KEY] = CAPTCHA_TEST_KEYS[parsed.data.CAPTCHA_PROVIDER];
  console.warn(`CAPTCHA: no keys configured, using ${parsed.data.CAPTCHA_PROVIDER}'s public TEST keys (every check passes). Set CAPTCHA_SITE_KEY / CAPTCHA_SECRET_KEY.`);
}

export const env = {
  ...parsed.data,
  isProd: parsed.data.NODE_ENV === "production",
  isTest: parsed.data.NODE_ENV === "test",
  corsOrigins: parsed.data.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean),
  mailEnabled: Boolean(parsed.data.SMTP_HOST && parsed.data.SMTP_USER && parsed.data.SMTP_PASSWORD),
};
