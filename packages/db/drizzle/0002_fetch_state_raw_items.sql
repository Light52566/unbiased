CREATE TABLE "raw_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"guid" text NOT NULL,
	"url" text NOT NULL,
	"title" text NOT NULL,
	"summary" text,
	"language" text NOT NULL,
	"country" char(2) NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "raw_items_country_check" CHECK ("raw_items"."country" ~ '^[A-Z]{2}$')
);
--> statement-breakpoint
CREATE TABLE "source_fetch_state" (
	"source_id" uuid PRIMARY KEY NOT NULL,
	"etag" text,
	"last_modified" text,
	"last_fetched_at" timestamp with time zone,
	"next_fetch_at" timestamp with time zone,
	"last_status" text,
	"last_http_status" integer,
	"last_error" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "fetch_interval_minutes" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "raw_items" ADD CONSTRAINT "raw_items_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_fetch_state" ADD CONSTRAINT "source_fetch_state_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "raw_items_source_guid_key" ON "raw_items" USING btree ("source_id","guid");--> statement-breakpoint
CREATE INDEX "raw_items_published_idx" ON "raw_items" USING btree ("published_at");--> statement-breakpoint
CREATE INDEX "source_fetch_state_next_fetch_idx" ON "source_fetch_state" USING btree ("next_fetch_at");--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_fetch_interval_minutes_check" CHECK ("sources"."fetch_interval_minutes" BETWEEN 15 AND 60);