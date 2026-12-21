CREATE TABLE "llm_purpose_usage" (
	"day" date NOT NULL,
	"purpose" text NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "llm_purpose_usage_pkey" PRIMARY KEY("day","purpose"),
	CONSTRAINT "llm_purpose_usage_purpose_check" CHECK ("llm_purpose_usage"."purpose" IN ('snippet', 'story'))
);
