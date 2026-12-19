-- Keep the visitor's address at a swarm's ingress (host-mode publish, one task per ingress node). Additive with a false default: every
-- cluster keeps its routing-mesh ingress, exactly as before, until the owner turns it on. Down: ALTER TABLE "Cluster" DROP COLUMN "ingressClientIp";
ALTER TABLE "Cluster" ADD COLUMN "ingressClientIp" BOOLEAN NOT NULL DEFAULT false;
