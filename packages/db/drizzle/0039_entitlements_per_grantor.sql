-- One row per source of a plan (#976): an admin gift and a purchase live side by side.
-- Existing rows are all `admin` and keep their place.
ALTER TABLE "entitlements" DROP CONSTRAINT "entitlements_pkey";--> statement-breakpoint
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_pkey" PRIMARY KEY("user_id","granted_by");--> statement-breakpoint
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_granted_by_check" CHECK ("entitlements"."granted_by" in ('admin', 'revenuecat'));
