-- Online consultations: a Google Meet on the doctor's own calendar.

ALTER TABLE "Appointment"
    ADD COLUMN "consultationMode"   TEXT NOT NULL DEFAULT 'in_person',
    ADD COLUMN "patientEmail"       TEXT,
    ADD COLUMN "meetLink"           TEXT,
    ADD COLUMN "googleEventId"      TEXT,
    ADD COLUMN "meetHostId"         TEXT,
    ADD COLUMN "meetEventStart"     TIMESTAMP(3),
    ADD COLUMN "meetSyncStatus"     TEXT,
    ADD COLUMN "meetSyncError"      TEXT,
    ADD COLUMN "meetNotifiedAt"     TIMESTAMP(3),
    ADD COLUMN "meetReminderSentAt" TIMESTAMP(3);

CREATE TABLE "GoogleCalendarConnection" (
    "id"              TEXT NOT NULL,
    "organizationId"  TEXT NOT NULL,
    "userId"          TEXT NOT NULL,
    "googleEmail"     TEXT NOT NULL,
    "refreshTokenEnc" TEXT NOT NULL,
    "status"          TEXT NOT NULL DEFAULT 'active',
    "connectedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"       TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GoogleCalendarConnection_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "GoogleCalendarConnection_userId_key" ON "GoogleCalendarConnection"("userId");
CREATE INDEX "GoogleCalendarConnection_organizationId_idx" ON "GoogleCalendarConnection"("organizationId");

ALTER TABLE "GoogleCalendarConnection"
    ADD CONSTRAINT "GoogleCalendarConnection_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
