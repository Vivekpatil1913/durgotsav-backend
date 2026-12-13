-- An earlier draft of 043 kept an index of the S3 photo library in these tables. The library now reads S3 live and
-- stores nothing about the photos in the database: remove them wherever that draft ran (a no-op everywhere else).
DROP TABLE IF EXISTS s3_photos;
DROP TABLE IF EXISTS s3_library_sync;
