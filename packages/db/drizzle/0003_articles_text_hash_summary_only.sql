ALTER TABLE "articles" ADD COLUMN "text" text;--> statement-breakpoint
ALTER TABLE "articles" ADD COLUMN "content_hash" text;--> statement-breakpoint
ALTER TABLE "raw_items" ADD COLUMN "extracted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "summary_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "articles_content_hash_key" ON "articles" USING btree ("content_hash");--> statement-breakpoint
CREATE INDEX "raw_items_pending_idx" ON "raw_items" USING btree ("fetched_at") WHERE "raw_items"."extracted_at" IS NULL;