-- DPDP consent on a Patient: when consent to collect/process their data was
-- obtained, and a snapshot of which staff member (id, name, role) obtained it.
-- Snapshot name/role so the legal record survives that user later being renamed
-- or removed. All four are cleared together when consent is withdrawn.
ALTER TABLE "Patient" ADD COLUMN IF NOT EXISTS "dpdpConsentAt" TIMESTAMP(3);
ALTER TABLE "Patient" ADD COLUMN IF NOT EXISTS "dpdpConsentById" TEXT;
ALTER TABLE "Patient" ADD COLUMN IF NOT EXISTS "dpdpConsentByName" TEXT;
ALTER TABLE "Patient" ADD COLUMN IF NOT EXISTS "dpdpConsentByRole" TEXT;
