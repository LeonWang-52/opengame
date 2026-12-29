-- Quota history must survive submission removal and include every new version.
CREATE TABLE IF NOT EXISTS "html_community_deployments" (
  "id" text PRIMARY KEY NOT NULL,
  "author_id" text NOT NULL,
  "deployed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_html_community_deployments_author_time"
  ON "html_community_deployments" ("author_id", "deployed_at");
--> statement-breakpoint
-- Preserve the existing rolling allowance when upgrading a populated database.
INSERT INTO "html_community_deployments" ("id", "author_id", "deployed_at")
SELECT "id", "author_id", "created_at" FROM "html_community_submissions"
WHERE "created_at" >= now() - interval '24 hours'
ON CONFLICT ("id") DO NOTHING;
