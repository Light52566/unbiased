CREATE TABLE "event_redirects" (
	"from_event_id" uuid PRIMARY KEY NOT NULL,
	"to_event_id" uuid NOT NULL,
	"merged_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_redirects_not_self_check" CHECK ("event_redirects"."from_event_id" <> "event_redirects"."to_event_id")
);
--> statement-breakpoint
ALTER TABLE "event_redirects" ADD CONSTRAINT "event_redirects_to_event_id_events_id_fk" FOREIGN KEY ("to_event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_redirects_to_idx" ON "event_redirects" USING btree ("to_event_id");