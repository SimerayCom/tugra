-- How many rollback images each app on the server keeps when the app sets no number of its own; null = 5, as before.
ALTER TABLE "Server" ADD COLUMN "cleanupImagesKeep" INTEGER;
