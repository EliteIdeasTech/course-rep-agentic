-- Support agent access: shared issue tracker + reversible portal overrides.
CREATE TABLE "support_issues" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "onboardingSessionId" UUID,
    "universityId" UUID,
    "universityName" TEXT NOT NULL,
    "portalUrl" TEXT,
    "step" TEXT,
    "symptom" TEXT NOT NULL,
    "details" TEXT,
    "studentInfo" JSONB,
    "status" TEXT NOT NULL DEFAULT 'open',
    "severity" TEXT NOT NULL DEFAULT 'normal',
    "source" TEXT NOT NULL,
    "assignee" TEXT,
    "linkedPrs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "resolution" TEXT,
    "idempotencyKey" TEXT,
    "createdBy" TEXT NOT NULL,
    "updatedBy" TEXT NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "support_issues_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "support_issues_idempotencyKey_key" ON "support_issues"("idempotencyKey");
CREATE INDEX "support_issues_status_updatedAt_idx" ON "support_issues"("status", "updatedAt");
CREATE INDEX "support_issues_universityId_idx" ON "support_issues"("universityId");
CREATE INDEX "support_issues_universityName_idx" ON "support_issues"("universityName");
CREATE INDEX "support_issues_userId_idx" ON "support_issues"("userId");
CREATE INDEX "support_issues_createdAt_idx" ON "support_issues"("createdAt");

CREATE TABLE "support_issue_events" (
    "id" UUID NOT NULL,
    "issueId" UUID NOT NULL,
    "actor" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT,
    "note" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "support_issue_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "support_issue_events_issueId_createdAt_idx" ON "support_issue_events"("issueId", "createdAt");
CREATE INDEX "support_issue_events_createdAt_idx" ON "support_issue_events"("createdAt");
ALTER TABLE "support_issue_events" ADD CONSTRAINT "support_issue_events_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "support_issues"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "support_portal_overrides" (
    "id" UUID NOT NULL,
    "universityKey" UUID NOT NULL,
    "universityId" UUID,
    "universityName" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "loginUrl" TEXT NOT NULL,
    "matchKey" TEXT NOT NULL,
    "lmsType" "LmsType",
    "reason" TEXT NOT NULL,
    "issueId" UUID,
    "previous" JSONB,
    "createdBy" TEXT NOT NULL,
    "revertedAt" TIMESTAMP(3),
    "revertedBy" TEXT,
    "revertReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "support_portal_overrides_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "support_portal_overrides_universityKey_revertedAt_idx" ON "support_portal_overrides"("universityKey", "revertedAt");
CREATE INDEX "support_portal_overrides_createdAt_idx" ON "support_portal_overrides"("createdAt");
