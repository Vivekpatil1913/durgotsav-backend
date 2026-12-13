// Verifies S3 access through the EC2 instance role. Never prints credentials.
//   npm run s3:check             -> resolves credentials via the default provider chain (no S3 request)
//   npm run s3:check -- --write  -> also PUTs, presigned-GETs and DELETEs one tiny object under _healthcheck/
// With S3_LIBRARY_PREFIX set it also checks the photo library: lists its photo, trash and website folders and loads
// one photo through a signed link; with --write it copies that photo to a test key in each of the three folders and
// removes the copies (s3:PutObject, s3:DeleteObject). The photo itself is never changed.
import { env } from "../src/config/env.js";
import {
  copyObject, deleteObject as deleteLibraryObject, isLibraryImage, libraryEnabled, libraryPrefix, listKeys,
  signedImageUrl, trashPrefix, websitePrefix,
} from "../src/modules/s3-library/library.storage.js";
import { checkS3Credentials, deleteObject, presignGetUrl, putObjectIfAbsent } from "../src/services/s3.service.js";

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
  const copies = folders.map((folder) => `${folder}_healthcheck-${stamp}.txt`);
  try {
    for (const folder of folders) {
      const { contents, truncated } = await listKeys(folder, { maxKeys: 100 });
      console.log(`✔ s3:ListBucket ${folder} — ${contents.filter(isLibraryImage).length} photo(s) in the first ${contents.length} key(s)${truncated ? ", more follow" : ""}`);
    }
    const photo = (await listKeys(libraryPrefix(), { maxKeys: 100 })).contents.find(isLibraryImage);
    if (!photo) {
      console.log("  The photo folder has no photos yet: upload one to check reading it");
    } else {
      const res = await fetch(await signedImageUrl(photo.Key), { headers: { Range: "bytes=0-1023" } });
      const bytes = (await res.arrayBuffer()).byteLength;
      if (!res.ok) throw new Error(`the signed photo link returned HTTP ${res.status}`);
      console.log(`✔ s3:GetObject through a signed link: ${photo.Key} (${bytes} bytes read, nothing saved)`);
      if (write) {
        for (const key of copies) {
          if (!(await copyObject(photo.Key, key))) throw new Error("the photo disappeared during the check");
          await deleteLibraryObject(key);
          console.log(`✔ s3:PutObject + s3:DeleteObject under ${key.slice(0, key.lastIndexOf("/") + 1)} (test copy removed)`);
        }
      } else {
        console.log("Run with -- --write to also test copying photos to the trash and website folders and removing them.");
      }
    }
  } catch (err) {
    // Removes the test copies made before the failure (never the photo itself)
    await Promise.allSettled(copies.map((key) => deleteLibraryObject(key)));
    console.error(`✘ Photo library: ${err.code ?? ""} ${err.message} — see the server log lines above for the missing permission`);
    process.exit(1);
  }
} else {
  console.log("Photo library: off (S3_LIBRARY_PREFIX is empty)");
}
