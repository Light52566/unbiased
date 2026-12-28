CREATE TABLE "custom_source_usage" (
	"day" date NOT NULL,
	"source_id" uuid NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_source_usage_pkey" PRIMARY KEY("day","source_id")
);
--> statement-breakpoint
ALTER TABLE "articles" ADD COLUMN "score_day" date;--> statement-breakpoint
ALTER TABLE "custom_source_usage" ADD CONSTRAINT "custom_source_usage_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "articles_source_score_day_idx" ON "articles" USING btree ("source_id","score_day") WHERE "articles"."score_day" IS NOT NULL;