ALTER TABLE "raw_items" ADD COLUMN "extract_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "raw_items" ADD COLUMN "next_extract_at" timestamp with time zone;