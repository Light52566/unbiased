ALTER TABLE "lists" ADD COLUMN "share_token" text;--> statement-breakpoint
CREATE UNIQUE INDEX "lists_share_token_key" ON "lists" USING btree ("share_token");