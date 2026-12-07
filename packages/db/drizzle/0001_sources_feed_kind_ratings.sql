ALTER TABLE "sources" ADD COLUMN "feed_url" text;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "prior_ratings" jsonb DEFAULT '[]'::jsonb NOT NULL;