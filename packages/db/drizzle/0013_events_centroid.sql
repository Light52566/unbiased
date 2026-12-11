DROP INDEX "event_articles_article_idx";--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "centroid" vector(1024);--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "embedding_model" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "article_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "events" SET "article_count" = (SELECT count(*) FROM "event_articles" WHERE "event_articles"."event_id" = "events"."id");--> statement-breakpoint
CREATE UNIQUE INDEX "event_articles_article_idx" ON "event_articles" USING btree ("article_id");