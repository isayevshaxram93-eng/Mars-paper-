CREATE TABLE "sheet_measurements" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"attempt" integer NOT NULL,
	"sheets" integer,
	"actual_kg" numeric(12, 1),
	"theoretical_kg" numeric(14, 3),
	"diff_kg" numeric(14, 3),
	"diff_percent" numeric(9, 2),
	"within" boolean,
	"units" jsonb NOT NULL,
	"cutter_id" uuid,
	"by_id" uuid NOT NULL,
	"reason" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sheet_measurements_kind_check" CHECK ("sheet_measurements"."kind" in ('fact', 'recheck', 'recut', 'confirm'))
);
--> statement-breakpoint
ALTER TABLE "price_entries" ADD COLUMN "cut_price" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "price_entries" ADD COLUMN "cut_max_discount" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "price_entries" ADD COLUMN "cut_min_price" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "price_kind" text DEFAULT 'plain' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "pricing_rule" text DEFAULT 'v2' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pricing_rule" text DEFAULT 'v2' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pricing_reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pricing_reviewed_by" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pricing_review_note" text;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD COLUMN "weight_kg" numeric(10, 1);--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD COLUMN "weighed_by" uuid;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD COLUMN "weighed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sheet_measurements" ADD CONSTRAINT "sheet_measurements_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_measurements" ADD CONSTRAINT "sheet_measurements_line_id_order_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_measurements" ADD CONSTRAINT "sheet_measurements_cutter_id_users_id_fk" FOREIGN KEY ("cutter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_measurements" ADD CONSTRAINT "sheet_measurements_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sheet_measurements_line_idx" ON "sheet_measurements" USING btree ("line_id","id");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_pricing_reviewed_by_users_id_fk" FOREIGN KEY ("pricing_reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_weighed_by_users_id_fk" FOREIGN KEY ("weighed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_entries" ADD CONSTRAINT "price_entries_cut_check" CHECK (("price_entries"."cut_price" is null and "price_entries"."cut_max_discount" is null and "price_entries"."cut_min_price" is null)
       or ("price_entries"."cut_price" > 0 and "price_entries"."cut_price" = trunc("price_entries"."cut_price") and "price_entries"."cut_max_discount" is not null
           and "price_entries"."cut_max_discount" >= 0 and "price_entries"."cut_max_discount" = trunc("price_entries"."cut_max_discount") and "price_entries"."cut_max_discount" < "price_entries"."cut_price"
           and ("price_entries"."cut_min_price" is null or ("price_entries"."cut_min_price" > 0 and "price_entries"."cut_min_price" = trunc("price_entries"."cut_min_price") and "price_entries"."cut_min_price" <= "price_entries"."cut_price"))));--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_price_kind_check" CHECK ("order_lines"."price_kind" in ('plain', 'cut', 'pack') and "order_lines"."pricing_rule" in ('v1', 'v2'));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_pricing_rule_check" CHECK ("orders"."pricing_rule" in ('v1', 'v2'));--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_weight_check" CHECK ("sheet_batches"."weight_kg" is null or "sheet_batches"."weight_kg" > 0);--> statement-breakpoint
-- ВР-16: всё, что оформлено до 11 ноября, посчитано по прежнему правилу (+0,75 %). Пересчёт подходящих
-- заказов выполняет программа один раз после миграции (src/db/reprice.ts), повторно — ничего не делает.
UPDATE "orders" SET "pricing_rule" = 'v1';--> statement-breakpoint
UPDATE "order_lines" SET "pricing_rule" = 'v1';--> statement-breakpoint
-- Вид продажи (ВР-4): листы и целый рулон с резкой — с резкой; пачки — за пачку; остальное — без резки.
UPDATE "order_lines" SET "price_kind" = CASE
  WHEN "kind" = 'sheets' OR ("kind" = 'rolls' AND "sheet_width_cm" IS NOT NULL) THEN 'cut'
  WHEN "kind" = 'packs' THEN 'pack' ELSE 'plain' END;--> statement-breakpoint
-- История измерений не меняется и не удаляется (ВР-10).
CREATE TRIGGER "sheet_measurements_append_only" BEFORE UPDATE OR DELETE ON "sheet_measurements" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();
