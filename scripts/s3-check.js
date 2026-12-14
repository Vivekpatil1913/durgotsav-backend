// Verifies S3 access through the EC2 instance role. Never prints credentials.
//   npm run s3:check             -> resolves credentials via the default provider chain (no S3 request)
//   npm run s3:check -- --write  -> also PUTs, GETs and DELETEs tiny objects under _healthcheck/ and thumbnail/_healthcheck/
import { env } from "../src/config/env.js";
import { checkS3Credentials, deleteObject, getObject, presignGetUrl, putObject, putObjectIfAbsent } from "../src/services/s3.service.js";
import {
  copyObject, deleteObject as deleteLibraryObject, getSmallObjectText, isLibraryImage, libraryEnabled, libraryPrefix, listKeys,
  putSmallObject, signedImageUrl, trashPrefix, websitePrefix,
} from "../src/modules/s3-library/library.storage.js";

console.log(`Bucket: ${env.AWS_S3_BUCKET_NAME || "(not set)"} · Region: ${env.AWS_REGION} · Storage mode: ${env.PARTICIPANT_IMAGE_STORAGE}`);
if (!env.AWS_S3_BUCKET_NAME) {
  console.error("AWS_S3_BUCKET_NAME is empty — see backend/.env.example");
  process.exit(1);
}

if (!(await checkS3Credentials())) process.exit(1);
console.log("✔ Credentials resolved from the default provider chain");

if (process.argv.includes("--write")) {
  const key = `_healthcheck/${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
  const body = `durgotsav s3 check ${Date.now()}`;
  try {
    await putObjectIfAbsent({ key, body, contentType: "text/plain" });
    console.log(`✔ s3:PutObject ${key}`);
    const { url } = await presignGetUrl(key);
    const res = await fetch(url);
    const text = await res.text();
    if (!res.ok || text !== body) throw new Error(`presigned GET returned HTTP ${res.status}`);
    console.log(`✔ s3:GetObject via presigned URL (expires in ${env.AWS_S3_PRESIGNED_URL_EXPIRY_SECONDS}s)`);
    // Display copies and thumbnails: written, read back as the API streams them, and a missing one must be a plain 404
    const image = `thumbnail/${key}`;
    await putObject({ key: image, body, contentType: "text/plain" });
    const read = await getObject(image);
    if ((await read?.Body.transformToString()) !== body) throw new Error("thumbnail/ object could not be read back");
    await deleteObject(image);
    console.log("✔ thumbnail/ images: PutObject, GetObject, DeleteObject");
    await getObject(image).then(
      () => console.log("✔ a missing image answers 404"),
      () => console.warn("! a missing image answers 403: grant the role s3:ListBucket on the bucket"),
    );
    await deleteObject(key);
    console.log("✔ s3:DeleteObject (test object removed)");
  } catch (err) {
    console.error(`✘ ${err.code ?? ""} ${err.message} — see the server log lines above for the missing permission`);
    process.exit(1);
  }
} else {
  console.log("Run with -- --write to test upload, presigned download and cleanup.");
}

if (libraryEnabled()) {
  const write = process.argv.includes("--write");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  // Not image names, so neither the admin page nor the website ever lists the test copies
  const folders = [libraryPrefix(), trashPrefix(), websitePrefix()];
  const copies = [libraryPrefix(), trashPrefix()].map((folder) => `${folder}_healthcheck-${stamp}.txt`);
  const note = `${websitePrefix()}_healthcheck-${stamp}.txt`;
  try {
    for (const folder of folders) {
      const { contents, truncated } = await listKeys(folder, { maxKeys: 100 });
      console.log(`✔ s3:ListBucket ${folder} — ${contents.filter(isLibraryImage).length} photo(s) in the first ${contents.length} key(s)${truncated ? ", more follow" : ""}`);
    }
    const saved = await getSmallObjectText(`${websitePrefix()}photo-count.json`);
    if (saved) {
      const count = JSON.parse(saved);
      console.log(`✔ s3:GetObject ${websitePrefix()}photo-count.json — ${count.total} photo(s), counted ${count.built_at}`);
    } else {
      console.log(`  No saved photo count yet (${websitePrefix()}photo-count.json): the API writes it after its first count`);
    }
    const photo = (await listKeys(libraryPrefix(), { maxKeys: 100 })).contents.find(isLibraryImage);
    if (!photo) {
      console.log("  The photo folder has no photos yet: upload one to check reading it");
    } else {
      const res = await fetch(await signedImageUrl(photo.Key), { headers: { Range: "bytes=0-1023" } });
      const bytes = (await res.arrayBuffer()).byteLength;
      if (!res.ok) throw new Error(`the signed photo link returned HTTP ${res.status}`);
      console.log(`✔ s3:GetObject through a signed link: ${photo.Key} (${bytes} bytes read, nothing saved)`);
    }
    if (write) {
      for (const key of photo ? copies : []) {
        if (!(await copyObject(photo.Key, key))) throw new Error("the photo disappeared during the check");
        await deleteLibraryObject(key);
        console.log(`✔ s3:PutObject + s3:DeleteObject under ${key.slice(0, key.lastIndexOf("/") + 1)} (test copy removed)`);
      }
      // The website folder holds only small objects: removed-photo markers and the photo count
      await putSmallObject(note, "durgotsav s3 check");
      if ((await getSmallObjectText(note)) !== "durgotsav s3 check") throw new Error(`${note} could not be read back`);
      await deleteLibraryObject(note);
      console.log(`✔ s3:PutObject + s3:GetObject + s3:DeleteObject under ${websitePrefix()} (test object removed)`);
    } else {
      console.log("Run with -- --write to also test writing to the trash and website folders and removing the test objects.");
    }
  } catch (err) {
    // Removes the test objects made before the failure (never the photo itself)
    await Promise.allSettled([...copies, note].map((key) => deleteLibraryObject(key)));
    console.error(`✘ Photo library: ${err.code ?? ""} ${err.message} — see the server log lines above for the missing permission`);
    process.exit(1);
  }
} else {
  console.log("Photo library: off (S3_LIBRARY_PREFIX is empty)");
}
