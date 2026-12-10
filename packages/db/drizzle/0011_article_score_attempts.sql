CREATE TABLE "article_score_attempts" (
	"article_id" uuid NOT NULL,
	"axis_id" text NOT NULL,
	"scorer_version" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	CONSTRAINT "article_score_attempts_pkey" PRIMARY KEY("article_id","axis_id","scorer_version")
);
--> statement-breakpoint
ALTER TABLE "article_score_attempts" ADD CONSTRAINT "article_score_attempts_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "article_score_attempts" ADD CONSTRAINT "article_score_attempts_axis_id_bias_axes_id_fk" FOREIGN KEY ("axis_id") REFERENCES "public"."bias_axes"("id") ON DELETE no action ON UPDATE no action;