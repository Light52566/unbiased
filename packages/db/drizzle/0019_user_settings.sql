CREATE TABLE "user_settings" (
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_settings_pkey" PRIMARY KEY("user_id","kind"),
	CONSTRAINT "user_settings_kind_check" CHECK ("user_settings"."kind" IN ('sources', 'axes', 'savedFeeds'))
);
--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;