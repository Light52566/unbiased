CREATE TABLE "llm_batch_items" (
	"batch_id" uuid NOT NULL,
	"custom_id" text NOT NULL,
	"article_id" uuid NOT NULL,
	"axis_id" text NOT NULL,
	"scorer_version" text NOT NULL,
	"source_id" uuid,
	"cache_key" text NOT NULL,
	"state" text DEFAULT 'submitted' NOT NULL,
	"answer" text,
	CONSTRAINT "llm_batch_items_pkey" PRIMARY KEY("batch_id","custom_id")
);
--> statement-breakpoint
CREATE TABLE "llm_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_id" text,
	"model" text NOT NULL,
	"status" text DEFAULT 'submitting' NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "llm_batch_items" ADD CONSTRAINT "llm_batch_items_batch_id_llm_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."llm_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_batch_items" ADD CONSTRAINT "llm_batch_items_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "llm_batch_items_live_key" ON "llm_batch_items" USING btree ("article_id","axis_id","scorer_version") WHERE "llm_batch_items"."state" <> 'failed';--> statement-breakpoint
CREATE INDEX "llm_batch_items_cache_key_idx" ON "llm_batch_items" USING btree ("cache_key");