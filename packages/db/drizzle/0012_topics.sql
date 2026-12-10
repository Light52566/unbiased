CREATE TABLE "article_topics" (
	"article_id" uuid NOT NULL,
	"topic_id" text NOT NULL,
	"assigned_by" text NOT NULL,
	"confidence" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "article_topics_pkey" PRIMARY KEY("article_id","topic_id"),
	CONSTRAINT "article_topics_confidence_check" CHECK ("article_topics"."confidence" IS NULL OR "article_topics"."confidence" BETWEEN 0 AND 1)
);
--> statement-breakpoint
CREATE TABLE "topics" (
	"id" text PRIMARY KEY NOT NULL,
	"name" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "topics_id_check" CHECK ("topics"."id" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length("topics"."id") <= 64)
);
--> statement-breakpoint
ALTER TABLE "article_topics" ADD CONSTRAINT "article_topics_article_id_articles_id_fk" FOREIGN KEY ("article_id") REFERENCES "public"."articles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "article_topics" ADD CONSTRAINT "article_topics_topic_id_topics_id_fk" FOREIGN KEY ("topic_id") REFERENCES "public"."topics"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "article_topics_topic_article_idx" ON "article_topics" USING btree ("topic_id","article_id");