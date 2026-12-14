// Routes of the S3 photo library (read live from S3; nothing about the photos is stored in the database).
//   Admin   /api/admin/s3-library/*   all photos by page number (10 / 20 / 50 / 100 a page) with the total count, the
//                                     photos removed from the website, the trash; remove from / restore to the
//                                     website, move to trash, restore, delete forever, count again; the website
//                                     order: photos shown first (page 1 on) and shown last (the last pages)
//   Public  /api/photos               the website's /photos page: every photo not removed, 10 a page by page number:
//                                     the photos shown first, then file-name order, then the photos shown last.
//                                     Its images are signed links straight to S3.
//           /api/photos/count         how many photos the website shows
import { Router } from "express";
import { z } from "zod";
import { cache } from "../../middleware/cache.js";
import { checkPermission } from "../../middleware/permission.js";
import { apiLimiter } from "../../middleware/rateLimit.js";
import { validate } from "../../middleware/validate.js";
import { audit } from "../../services/audit.service.js";
import { asyncHandler } from "../../utils/errors.js";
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
const cursor = z.string().max(900).refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "Invalid position").default("");
const pageNumber = z.coerce.number().int().min(1).max(10_000_000).default(1);

const listSchema = z.object({
  set: z.enum(library.SET_NAMES).default("all"),
  q: z.string().max(200).refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "Invalid search").default(""),
  after: cursor,
  page: pageNumber,
  limit: z.coerce.number().int().refine((n) => library.PAGE_SIZES.includes(n), `One of ${library.PAGE_SIZES.join(", ")}`).default(20),
  list: z.enum(library.ORDER_LISTS).default("first"),
});
const orderList = z.enum(library.ORDER_LISTS);
// 1 = the first place of the list
const position = z.number().int().min(1).max(100_000);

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

// on_website false = remove from the website, true = restore to it (the photo itself is never changed)
adminLibraryRouter.post("/website", write, validate({ body: names(fileName).extend({ on_website: z.boolean() }) }), asyncHandler(async (req, res) => {
  const result = req.body.on_website ? await library.restoreToWebsite(req.body.ids) : await library.removeFromWebsite(req.body.ids);
  record(req, req.body.on_website ? "s3_photo_show" : "s3_photo_hide", result);
  res.json({ data: result });
}));

// Count the folder again in the background (after photos were uploaded to S3 directly)
adminLibraryRouter.post("/recount", write, asyncHandler(async (req, res) => {
  res.status(202).json({ data: library.recountNow() });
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

// Website order. list "first": shown from page 1 on; "last": on the last pages. Without a position the photos go to
// the end of the list. A photo already in either list moves.
adminLibraryRouter.post("/order/pin", write, validate({ body: names(fileName).extend({ list: orderList, position: position.optional() }) }), asyncHandler(async (req, res) => {
  const result = await library.pinToWebsiteOrder(req.body.ids, req.body.list, req.body.position);
  if (result.ok.length) audit(req, `s3_photo_order_${req.body.list}`, "s3_photo", null, { count: result.ok.length, names: result.ok, position: req.body.position ?? "end" });
  res.json({ data: result });
}));

adminLibraryRouter.post("/order/move", write, validate({ body: z.object({ id: fileName, list: orderList, position }) }), asyncHandler(async (req, res) => {
  const result = await library.moveInWebsiteOrder(req.body.id, req.body.list, req.body.position);
  audit(req, "s3_photo_order_move", "s3_photo", null, { name: result.name, list: result.list, position: result.position });
  res.json({ data: result });
}));

adminLibraryRouter.post("/order/unpin", write, validate({ body: names(fileName) }), asyncHandler(async (req, res) => {
  const result = await library.unpinFromWebsiteOrder(req.body.ids);
  record(req, "s3_photo_order_clear", result);
  res.json({ data: result });
}));

// ---------------------------------------------------------------- public

export const publicPhotosRouter = Router();

publicPhotosRouter.get("/count", apiLimiter, cache(30), asyncHandler(async (req, res) => {
  res.json({ data: await library.publicSummary() });
}));

publicPhotosRouter.get("/", apiLimiter, cache(30), validate({ query: z.object({ page: pageNumber }) }), asyncHandler(async (req, res) => {
  res.json(await library.publicList(req.query));
}));
