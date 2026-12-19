-- Volume names a compose app keeps from before Tugra held its file (empty for every existing app)
ALTER TABLE "Application" ADD COLUMN "composeKeptVolumes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
