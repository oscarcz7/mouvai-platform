-- Spec 012: Enable R03 administrative unit suspension
ALTER TABLE "units" ADD COLUMN "suspended_until" TIMESTAMPTZ;
