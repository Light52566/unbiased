CREATE TABLE "client_activity" (
	"day" date NOT NULL,
	"client_hash" char(64) NOT NULL,
	CONSTRAINT "client_activity_pkey" PRIMARY KEY("day","client_hash")
);
--> statement-breakpoint
CREATE TABLE "llm_control" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"daily_budget_usd" numeric(12, 6),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "llm_control_single_row" CHECK ("llm_control"."id" = 1),
	CONSTRAINT "llm_control_budget_check" CHECK ("llm_control"."daily_budget_usd" IS NULL OR "llm_control"."daily_budget_usd" >= 0)
);
--> statement-breakpoint
CREATE TABLE "llm_usage" (
	"day" date NOT NULL,
	"model" text NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "llm_usage_pkey" PRIMARY KEY("day","model")
);
--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "active" boolean DEFAULT true NOT NULL;