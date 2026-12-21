-- The instance owner's per-app opt-in for the app's own traefik.* labels (off for every existing app)
ALTER TABLE "Application" ADD COLUMN "allowProxyLabels" BOOLEAN NOT NULL DEFAULT false;
