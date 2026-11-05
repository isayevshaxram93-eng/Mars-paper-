CREATE TABLE "app_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Служебные сведения: уникальный номер установки и дата создания базы.
INSERT INTO "app_meta" ("key", "value") VALUES ('installation_id', gen_random_uuid()::text), ('database_created_at', now()::text);
