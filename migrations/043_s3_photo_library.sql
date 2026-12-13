-- S3 photo library (Admin → S3 Photo Library, website /photos). The library is read live from S3
-- (src/modules/s3-library): nothing about the photos is stored in the database. Only the permission is set up here.

-- Permission: Admin may browse and show photos on / remove them from the website; moving to trash, restoring and
-- deleting forever (delete level) is granted per role on the Roles page. Super Admin (is_admin) always has every level.
UPDATE roles
   SET permissions = permissions || '{"s3_library": {"read": true, "write": true}}'::jsonb
 WHERE slug = 'admin';
