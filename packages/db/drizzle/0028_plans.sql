CREATE TABLE "entitlements" (
	"user_id" text PRIMARY KEY NOT NULL,
	"plan_id" text NOT NULL,
	"granted_by" text NOT NULL,
	"ends_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entitlements_plan_check" CHECK ("entitlements"."plan_id" <> 'free')
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" text PRIMARY KEY NOT NULL,
	"snippet_words_per_month" integer NOT NULL,
	"custom_sources" integer NOT NULL,
	"all_sources" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plans_id_check" CHECK ("plans"."id" IN ('free', 'gold', 'diamond')),
	CONSTRAINT "plans_limits_check" CHECK ("plans"."snippet_words_per_month" >= 0 AND "plans"."custom_sources" >= 0)
);
--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "in_free_plan" boolean;--> statement-breakpoint
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entitlements" ADD CONSTRAINT "entitlements_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- The owner edits these on the admin dashboard; the seed never touches them.
INSERT INTO "plans" ("id", "snippet_words_per_month", "custom_sources", "all_sources") VALUES
	('free', 100, 0, false),
	('gold', 1000, 0, true),
	('diamond', 5000, 5, true);
