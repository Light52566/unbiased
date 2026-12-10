CREATE TABLE "llm_spend" (
	"day" date PRIMARY KEY NOT NULL,
	"usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "llm_spend_usd_check" CHECK ("llm_spend"."usd" >= 0)
);
