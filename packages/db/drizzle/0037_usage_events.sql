CREATE TABLE "usage_events" (
	"day" date NOT NULL,
	"event" text NOT NULL,
	"install_hash" char(64) NOT NULL,
	CONSTRAINT "usage_events_pkey" PRIMARY KEY("day","event","install_hash"),
	CONSTRAINT "usage_events_event_check" CHECK ("usage_events"."event" in ('sign_up', 'feed_open', 'snippet_scored', 'limit_reached'))
);
