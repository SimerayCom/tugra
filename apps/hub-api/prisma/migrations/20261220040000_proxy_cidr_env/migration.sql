-- Opt-in: give a classic app the proxy's address as TUGRA_PROXY_CIDR (false for every existing app: nothing changes until its owner turns it on)
ALTER TABLE "Application" ADD COLUMN "proxyCidrEnv" BOOLEAN NOT NULL DEFAULT false;
