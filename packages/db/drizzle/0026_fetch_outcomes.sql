CREATE TABLE "fetch_outcomes" (
	"day" date NOT NULL,
	"source_id" uuid NOT NULL,
	"status" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "fetch_outcomes_pkey" PRIMARY KEY("day","source_id","status")
);
--> statement-breakpoint
ALTER TABLE "fetch_outcomes" ADD CONSTRAINT "fetch_outcomes_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;