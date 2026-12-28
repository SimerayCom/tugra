-- Errors, grouped: where they come from, the groups, how many on each day, a few examples, and which events were counted lately.
-- Additive: five new tables, empty until an app sends errors or someone connects a service; an older hub never looks at them.
-- Down: DROP TABLE "ErrorSeen"; DROP TABLE "ErrorSample"; DROP TABLE "ErrorDay"; DROP TABLE "ErrorGroup"; DROP TABLE "ObserveSource";
CREATE TABLE "ObserveSource" (
  "id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "teamId" TEXT,
  "appId" TEXT,
  "name" TEXT NOT NULL,
  "externalApp" TEXT,
  "keyEnc" TEXT,
  "personKeyEnc" TEXT NOT NULL,
  "allowedKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "retentionDays" INTEGER NOT NULL DEFAULT 30,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "lastEventAt" TIMESTAMP(3),
  "syncedAt" TIMESTAMP(3),
  "syncedTo" TIMESTAMP(3),
  "nextAt" TIMESTAMP(3),
  "leaseUntil" TIMESTAMPTZ(3),
  "leaseBy" TEXT,
  "failure" TEXT,
  "failures" INTEGER NOT NULL DEFAULT 0,
  "dropped" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ObserveSource_pkey" PRIMARY KEY ("id"),
  -- without an owner nobody could be refused, with two nobody knows whose it is
  CONSTRAINT "ObserveSource_one_owner" CHECK (("teamId" IS NULL) <> ("appId" IS NULL))
);
CREATE UNIQUE INDEX "ObserveSource_appId_key" ON "ObserveSource"("appId");
CREATE UNIQUE INDEX "ObserveSource_teamId_kind_externalApp_key" ON "ObserveSource"("teamId", "kind", "externalApp");
CREATE INDEX "ObserveSource_nextAt_idx" ON "ObserveSource"("nextAt");
ALTER TABLE "ObserveSource" ADD CONSTRAINT "ObserveSource_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ObserveSource" ADD CONSTRAINT "ObserveSource_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ErrorGroup" (
  "id" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "service" TEXT NOT NULL DEFAULT '',
  "title" TEXT NOT NULL,
  "detail" TEXT NOT NULL DEFAULT '',
  "culprit" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'open',
  "count" INTEGER NOT NULL DEFAULT 0,
  "firstAt" TIMESTAMP(3) NOT NULL,
  "lastAt" TIMESTAMP(3) NOT NULL,
  "firstRelease" TEXT,
  "lastRelease" TEXT,
  "firstCommit" TEXT,
  "lastCommit" TEXT,
  "resolvedAt" TIMESTAMP(3),
  "resolvedIn" TEXT,
  "returnedAt" TIMESTAMP(3),
  "externalState" TEXT,
  "link" TEXT,
  "sampleRef" TEXT,
  "sampleDone" TEXT,
  CONSTRAINT "ErrorGroup_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ErrorGroup_sourceId_fingerprint_key" ON "ErrorGroup"("sourceId", "fingerprint");
CREATE INDEX "ErrorGroup_sourceId_status_lastAt_idx" ON "ErrorGroup"("sourceId", "status", "lastAt");
CREATE INDEX "ErrorGroup_lastAt_idx" ON "ErrorGroup"("lastAt");
ALTER TABLE "ErrorGroup" ADD CONSTRAINT "ErrorGroup_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "ObserveSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ErrorDay" (
  "groupId" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "count" INTEGER NOT NULL,
  "people" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "ErrorDay_pkey" PRIMARY KEY ("groupId","day")
);
CREATE INDEX "ErrorDay_day_idx" ON "ErrorDay"("day");
ALTER TABLE "ErrorDay" ADD CONSTRAINT "ErrorDay_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ErrorGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ErrorSample" (
  "id" TEXT NOT NULL,
  "groupId" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "at" TIMESTAMP(3) NOT NULL,
  "release" TEXT,
  "person" TEXT,
  "data" BYTEA NOT NULL,
  CONSTRAINT "ErrorSample_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ErrorSample_groupId_key_key" ON "ErrorSample"("groupId", "key");
CREATE INDEX "ErrorSample_sourceId_person_idx" ON "ErrorSample"("sourceId", "person");
CREATE INDEX "ErrorSample_at_idx" ON "ErrorSample"("at");
ALTER TABLE "ErrorSample" ADD CONSTRAINT "ErrorSample_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "ErrorGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ErrorSeen" (
  "sourceId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ErrorSeen_pkey" PRIMARY KEY ("sourceId","key")
);
CREATE INDEX "ErrorSeen_at_idx" ON "ErrorSeen"("at");
ALTER TABLE "ErrorSeen" ADD CONSTRAINT "ErrorSeen_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "ObserveSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;
