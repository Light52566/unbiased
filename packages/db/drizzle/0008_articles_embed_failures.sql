ALTER TABLE "articles" ADD COLUMN "embed_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "articles" ADD COLUMN "embed_failed_at" timestamp with time zone;