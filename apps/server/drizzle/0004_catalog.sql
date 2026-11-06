CREATE TABLE "manufacturers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"name_norm" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "manufacturers_name_check" CHECK (length(btrim("manufacturers"."name")) between 1 and 100 and length("manufacturers"."name_norm") > 0)
);
--> statement-breakpoint
CREATE TABLE "material_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"name_norm" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "material_types_kind_check" CHECK ("material_types"."kind" in ('paper', 'laminate')),
	CONSTRAINT "material_types_name_check" CHECK (length(btrim("material_types"."name")) between 1 and 100 and length("material_types"."name_norm") > 0)
);
--> statement-breakpoint
CREATE TABLE "price_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mode" text NOT NULL,
	"value" text NOT NULL,
	"filter" jsonb NOT NULL,
	"rows" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid
);
--> statement-breakpoint
CREATE TABLE "price_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"product_id" uuid NOT NULL,
	"format_id" uuid,
	"currency" text DEFAULT 'UZS' NOT NULL,
	"base_price" numeric(14, 2) NOT NULL,
	"max_discount" numeric(14, 2) DEFAULT '0' NOT NULL,
	"min_price" numeric(14, 2),
	"min_qty_for_discount" numeric(12, 1),
	"reason" text,
	"batch_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "price_entries_currency_check" CHECK ("price_entries"."currency" = 'UZS'),
	CONSTRAINT "price_entries_whole_check" CHECK ("price_entries"."base_price" = trunc("price_entries"."base_price") and "price_entries"."max_discount" = trunc("price_entries"."max_discount")
       and ("price_entries"."min_price" is null or "price_entries"."min_price" = trunc("price_entries"."min_price"))),
	CONSTRAINT "price_entries_base_check" CHECK ("price_entries"."base_price" > 0),
	CONSTRAINT "price_entries_discount_check" CHECK ("price_entries"."max_discount" >= 0 and "price_entries"."max_discount" < "price_entries"."base_price"),
	CONSTRAINT "price_entries_min_check" CHECK ("price_entries"."min_price" is null or ("price_entries"."min_price" > 0 and "price_entries"."min_price" <= "price_entries"."base_price")),
	CONSTRAINT "price_entries_min_qty_check" CHECK ("price_entries"."min_qty_for_discount" is null or "price_entries"."min_qty_for_discount" > 0)
);
--> statement-breakpoint
CREATE TABLE "product_formats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_id" uuid NOT NULL,
	"width_cm" numeric(6, 1) NOT NULL,
	"length_cm" numeric(6, 1),
	"sheets_per_pack" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "product_formats_width_check" CHECK ("product_formats"."width_cm" between 1 and 1000),
	CONSTRAINT "product_formats_length_check" CHECK ("product_formats"."length_cm" is null or "product_formats"."length_cm" between 1 and 1000),
	CONSTRAINT "product_formats_pack_check" CHECK ("product_formats"."sheets_per_pack" is null or "product_formats"."sheets_per_pack" between 1 and 100000),
	CONSTRAINT "product_formats_shape_check" CHECK (("product_formats"."length_cm" is null) = ("product_formats"."sheets_per_pack" is null))
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"category" text NOT NULL,
	"manufacturer_id" uuid NOT NULL,
	"type_id" uuid NOT NULL,
	"density_gsm" integer,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "products_category_check" CHECK ("products"."category" in ('roll_paper', 'china_sheets', 'laminate')),
	CONSTRAINT "products_density_check" CHECK (("products"."category" = 'laminate' and "products"."density_gsm" is null)
       or ("products"."category" <> 'laminate' and "products"."density_gsm" between 10 and 2000))
);
--> statement-breakpoint
ALTER TABLE "manufacturers" ADD CONSTRAINT "manufacturers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "material_types" ADD CONSTRAINT "material_types_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_batches" ADD CONSTRAINT "price_batches_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_entries" ADD CONSTRAINT "price_entries_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_entries" ADD CONSTRAINT "price_entries_format_id_product_formats_id_fk" FOREIGN KEY ("format_id") REFERENCES "public"."product_formats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_entries" ADD CONSTRAINT "price_entries_batch_id_price_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."price_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_entries" ADD CONSTRAINT "price_entries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_formats" ADD CONSTRAINT "product_formats_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_formats" ADD CONSTRAINT "product_formats_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_manufacturer_id_manufacturers_id_fk" FOREIGN KEY ("manufacturer_id") REFERENCES "public"."manufacturers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_type_id_material_types_id_fk" FOREIGN KEY ("type_id") REFERENCES "public"."material_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "manufacturers_name_key" ON "manufacturers" USING btree ("name_norm");--> statement-breakpoint
CREATE UNIQUE INDEX "material_types_name_key" ON "material_types" USING btree ("kind","name_norm");--> statement-breakpoint
CREATE INDEX "price_entries_item_idx" ON "price_entries" USING btree ("product_id","format_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_formats_key" ON "product_formats" USING btree ("product_id","width_cm",coalesce("length_cm", 0),coalesce("sheets_per_pack", 0));--> statement-breakpoint
CREATE UNIQUE INDEX "products_identity_key" ON "products" USING btree ("category","manufacturer_id","type_id",coalesce("density_gsm", 0));--> statement-breakpoint
-- История цен только добавляется (№94, №146): изменить или удалить прошлую цену нельзя.
CREATE TRIGGER "price_entries_append_only" BEFORE UPDATE OR DELETE ON "price_entries" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "price_batches_append_only" BEFORE UPDATE OR DELETE ON "price_batches" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
-- Товары, форматы и справочники не удаляются — только убираются из продажи.
CREATE TRIGGER "products_no_delete" BEFORE DELETE ON "products" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "product_formats_no_delete" BEFORE DELETE ON "product_formats" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "manufacturers_no_delete" BEFORE DELETE ON "manufacturers" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "material_types_no_delete" BEFORE DELETE ON "material_types" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();
