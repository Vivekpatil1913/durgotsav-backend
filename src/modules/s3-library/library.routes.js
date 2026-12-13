// Routes of the S3 photo library (read live from S3; nothing about the photos is stored in the database).
//   Admin   /api/admin/s3-library/*   browse the photo, website and trash folders (Next / Previous), show on / remove
//                                     from the website, move to trash, restore, delete forever
//   Public  /api/photos               the website's /photos page, 20 a page, smallest first. Its images are signed links
//                                     to the website copies, named by size and code: a visitor never sees a file name.
import { Router } from "express";
import { z } from "zod";
import { cache } from "../../middleware/cache.js";
import { checkPermission } from "../../middleware/permission.js";
import { apiLimiter } from "../../middleware/rateLimit.js";
import { validate } from "../../middleware/validate.js";
import { audit } from "../../services/audit.service.js";
import { asyncHandler } from "../../utils/errors.js";
import { WEBSITE_NAME_RE } from "./library.codes.js";
import * as library from "./library.service.js";
import { isImageKey } from "./library.storage.js";

// ---------------------------------------------------------------- admin

export const adminLibraryRouter = Router();
adminLibraryRouter.use(checkPermission("s3_library", "read"));

// A file name inside a folder (as the lists give it): no leading "/", no "." or ".." part, no control characters, and
// an image extension. Joined to the folder's prefix, it can only name a key inside that folder.
const fileName = z.string().min(1).max(900).refine(
  (s) => !s.startsWith("/") && !/[\u0000-\u001f\u007f]/.test(s) && !s.split("/").some((part) => part === "." || part === "..") && isImageKey(s),
  "Not a photo file name",
);
const websiteName = z.string().regex(WEBSITE_NAME_RE, "Not a website photo");
const cursor = z.string().max(900).refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "Invalid position").default("");

const listSchema = z.object({
  set: z.enum(library.SET_NAMES).default("all"),
  q: z.string().max(200).refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "Invalid search").default(""),
  after: cursor,
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const names = (item) => z.object({
  ids: z.array(item)
    .min(1, "Select at least one photo")
    .max(library.MAX_ACTION_IDS, `At most ${library.MAX_ACTION_IDS} photos at a time`)
    .transform((ids) => [...new Set(ids)]),
});

adminLibraryRouter.get("/", validate({ query: listSchema }), asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await library.adminList(req.query));
}));

// One audit entry per action: who did it, and to which files
function record(req, action, result) {
  if (result.ok.length) audit(req, action, "s3_photo", null, { count: result.ok.length, names: result.ok });
}

const write = checkPermission("s3_library", "write");
const deleteLevel = checkPermission("s3_library", "delete");

adminLibraryRouter.post("/website", write, validate({ body: names(fileName).extend({ on_website: z.boolean() }) }), asyncHandler(async (req, res) => {
  const result = req.body.on_website ? await library.showOnWebsite(req.body.ids) : await library.hideFromWebsite(req.body.ids);
  record(req, req.body.on_website ? "s3_photo_show" : "s3_photo_hide", result);
  res.json({ data: result });
}));

adminLibraryRouter.post("/website/remove", write, validate({ body: names(websiteName) }), asyncHandler(async (req, res) => {
  const result = await library.removeWebsiteCopies(req.body.ids);
  record(req, "s3_photo_hide", result);
  res.json({ data: result });
}));

adminLibraryRouter.post("/trash", deleteLevel, validate({ body: names(fileName) }), asyncHandler(async (req, res) => {
  const result = await library.moveToTrash(req.body.ids);
  record(req, "s3_photo_trash", result);
  res.json({ data: result });
}));

adminLibraryRouter.post("/restore", deleteLevel, validate({ body: names(fileName) }), asyncHandler(async (req, res) => {
  const result = await library.restoreFromTrash(req.body.ids);
  record(req, "s3_photo_restore", result);
  res.json({ data: result });
}));

adminLibraryRouter.post("/delete", deleteLevel, validate({ body: names(fileName) }), asyncHandler(async (req, res) => {
  const result = await library.deleteForever(req.body.ids);
  record(req, "s3_photo_delete_forever", result);
  res.json({ data: result });
}));

// ---------------------------------------------------------------- public

export const publicPhotosRouter = Router();

const pageSchema = z.object({ after: z.union([z.literal(""), websiteName]).default("") });

publicPhotosRouter.get("/", apiLimiter, cache(30), validate({ query: pageSchema }), asyncHandler(async (req, res) => {
  res.json(await library.publicList(req.query));
}));
