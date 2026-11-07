CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid
);
--> statement-breakpoint
CREATE TABLE "sheet_batch_moves" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"type" text NOT NULL,
	"sheets" integer NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by_id" uuid,
	CONSTRAINT "sheet_batch_moves_type_check" CHECK ("sheet_batch_moves"."type" in ('receipt'))
);
--> statement-breakpoint
CREATE TABLE "sheet_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"product_id" uuid NOT NULL,
	"sheet_width_cm" numeric(6, 1) NOT NULL,
	"sheet_length_cm" numeric(6, 1) NOT NULL,
	"density_gsm" integer NOT NULL,
	"sheets" integer NOT NULL,
	"order_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"cutter_id" uuid,
	"status" text DEFAULT 'available' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "sheet_batches_sheets_check" CHECK ("sheet_batches"."sheets" > 0),
	CONSTRAINT "sheet_batches_status_check" CHECK ("sheet_batches"."status" in ('available'))
);
--> statement-breakpoint
ALTER TABLE "stock_corrections" ADD COLUMN "kind" text DEFAULT 'stock' NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_corrections" ADD COLUMN "cut_id" uuid;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "billed_kg" numeric(14, 3);--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "billed_sheets" integer;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "actual_sheets" integer;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "fact_state" text;--> statement-breakpoint
ALTER TABLE "app_settings" ADD CONSTRAINT "app_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batch_moves" ADD CONSTRAINT "sheet_batch_moves_batch_id_sheet_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."sheet_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batch_moves" ADD CONSTRAINT "sheet_batch_moves_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_line_id_order_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_cutter_id_users_id_fk" FOREIGN KEY ("cutter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sheet_batch_moves_batch_idx" ON "sheet_batch_moves" USING btree ("batch_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "sheet_batches_number_key" ON "sheet_batches" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "sheet_batches_line_key" ON "sheet_batches" USING btree ("line_id");--> statement-breakpoint
CREATE INDEX "sheet_batches_product_idx" ON "sheet_batches" USING btree ("product_id","status");--> statement-breakpoint
ALTER TABLE "stock_corrections" ADD CONSTRAINT "stock_corrections_kind_check" CHECK (("stock_corrections"."kind" = 'stock' and "stock_corrections"."cut_id" is null) or ("stock_corrections"."kind" = 'production' and "stock_corrections"."cut_id" is not null));--> statement-breakpoint
-- Л-1, Л-6 (docs/17): вес к оплате = теоретический вес × 1,0075, количество к оплате = заказано.
-- Позиции, взвешенные до новых правил, считаются проверенными.
UPDATE "order_lines" l SET
  "billed_sheets" = l."sheets",
  "billed_kg" = round(l."sheet_width_cm" * l."sheet_length_cm" / 10000 * p."density_gsm" / 1000 * l."sheets" * 1.0075, 3),
  "fact_state" = CASE WHEN l."actual_kg" IS NULL THEN 'none' ELSE 'ok' END
FROM "products" p WHERE p."id" = l."product_id" AND l."kind" = 'sheets';--> statement-breakpoint
-- Переход: суммы незавершённых заказов пересчитываются по новой формуле (оплат в программе ещё нет).
CREATE TEMP TABLE "_repriced" ON COMMIT DROP AS
  SELECT l."id", l."order_id", l."sum" AS "before",
         round(l."sheet_width_cm" * l."sheet_length_cm" / 10000 * p."density_gsm" / 1000 * l."sheets" * 1.0075 * l."price")::bigint AS "after"
    FROM "order_lines" l JOIN "orders" o ON o."id" = l."order_id" JOIN "products" p ON p."id" = l."product_id"
   WHERE l."kind" = 'sheets' AND l."state" = 'open' AND o."status" IN ('placed', 'in_workshop', 'ready');--> statement-breakpoint
UPDATE "order_lines" l SET "sum" = r."after" FROM "_repriced" r WHERE r."id" = l."id";--> statement-breakpoint
INSERT INTO "order_events" ("order_id", "type", "data")
  SELECT o."id", 'repriced', jsonb_build_object('rule', 'Л-1', 'totalBefore', o."total",
         'total', (SELECT coalesce(sum(x."sum"), 0) FROM "order_lines" x WHERE x."order_id" = o."id" AND x."state" IN ('open', 'issued')))
    FROM "orders" o WHERE o."id" IN (SELECT "order_id" FROM "_repriced");--> statement-breakpoint
UPDATE "orders" o SET "total" = (SELECT coalesce(sum(x."sum"), 0) FROM "order_lines" x WHERE x."order_id" = o."id" AND x."state" IN ('open', 'issued')),
       "version" = o."version" + 1
 WHERE o."id" IN (SELECT "order_id" FROM "_repriced");--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_fact_check" CHECK (("order_lines"."kind" = 'sheets') = ("order_lines"."fact_state" is not null and "order_lines"."billed_kg" is not null and "order_lines"."billed_sheets" is not null)
          and ("order_lines"."fact_state" is null or "order_lines"."fact_state" in ('none', 'weight_recheck', 'weight_confirm', 'count_agree', 'ok'))
          and ("order_lines"."actual_sheets" is null or "order_lines"."actual_sheets" > 0) and ("order_lines"."billed_sheets" is null or "order_lines"."billed_sheets" > 0));--> statement-breakpoint
CREATE TRIGGER "sheet_batches_no_delete" BEFORE DELETE ON "sheet_batches" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "sheet_batch_moves_append_only" BEFORE UPDATE OR DELETE ON "sheet_batch_moves" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
INSERT INTO "app_settings" ("key", "value") VALUES ('sheet_count_tolerance', '100'::jsonb);
