-- Before the unique index: where several sources share a feed, keep it on one (curated first,
-- then the oldest) and clear it on the rest. Rows are kept so their articles and scores survive.
UPDATE "sources" SET "feed_url" = NULL
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY "feed_url" ORDER BY "is_curated" DESC, "created_at", "id"
    ) AS "rank"
    FROM "sources"
    WHERE "feed_url" IS NOT NULL
  ) AS "ranked"
  WHERE "rank" > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "sources_feed_url_key" ON "sources" USING btree ("feed_url");
