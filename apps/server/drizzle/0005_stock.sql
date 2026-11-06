CREATE TABLE "document_sequences" (
	"prefix" text PRIMARY KEY NOT NULL,
	"next_value" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "receipt_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"receipt_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"format_id" uuid NOT NULL,
	"cost_per_kg_usd" numeric(12, 2),
	CONSTRAINT "receipt_groups_cost_check" CHECK ("receipt_groups"."cost_per_kg_usd" is null or "receipt_groups"."cost_per_kg_usd" > 0)
);
--> statement-breakpoint
CREATE TABLE "receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"status" text DEFAULT 'awaiting' NOT NULL,
	"note" text,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	CONSTRAINT "receipts_status_check" CHECK ("receipts"."status" in ('awaiting', 'confirmed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"product_id" uuid NOT NULL,
	"format_id" uuid NOT NULL,
	"weight_kg" numeric(12, 1),
	"order_ref" text,
	"note" text,
	"status" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	"close_reason" text,
	CONSTRAINT "reservations_kind_check" CHECK ("reservations"."kind" in ('units', 'weight')),
	CONSTRAINT "reservations_status_check" CHECK ("reservations"."status" in ('active', 'issued', 'cancelled')),
	CONSTRAINT "reservations_weight_check" CHECK (("reservations"."kind" = 'weight') = ("reservations"."weight_kg" is not null) and ("reservations"."weight_kg" is null or "reservations"."weight_kg" > 0))
);
--> statement-breakpoint
CREATE TABLE "stock_corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"unit_id" uuid NOT NULL,
	"expected_weight_kg" numeric(12, 1) NOT NULL,
	"new_weight_kg" numeric(12, 1) NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by" uuid,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text,
	CONSTRAINT "stock_corrections_status_check" CHECK ("stock_corrections"."status" in ('pending', 'confirmed', 'rejected')),
	CONSTRAINT "stock_corrections_weight_check" CHECK ("stock_corrections"."new_weight_kg" >= 0),
	CONSTRAINT "stock_corrections_reason_check" CHECK (length(btrim("stock_corrections"."reason")) >= 3)
);
--> statement-breakpoint
CREATE TABLE "stock_movements" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"unit_id" uuid NOT NULL,
	"type" text NOT NULL,
	"delta_kg" numeric(12, 1) NOT NULL,
	"weight_after_kg" numeric(12, 1) NOT NULL,
	"reservation_id" uuid,
	"correction_id" uuid,
	"reason" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by_id" uuid,
	CONSTRAINT "stock_movements_type_check" CHECK ("stock_movements"."type" in ('receipt', 'cut_take', 'cut_return', 'issue', 'correction')),
	CONSTRAINT "stock_movements_after_check" CHECK ("stock_movements"."weight_after_kg" >= 0)
);
--> statement-breakpoint
CREATE TABLE "stock_units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"product_id" uuid NOT NULL,
	"format_id" uuid NOT NULL,
	"manufacturer_id" uuid NOT NULL,
	"receipt_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"factory_number" text,
	"declared_weight_kg" numeric(12, 1) NOT NULL,
	"initial_weight_kg" numeric(12, 1),
	"current_weight_kg" numeric(12, 1) DEFAULT '0' NOT NULL,
	"cost_per_kg_usd" numeric(12, 2),
	"state" text DEFAULT 'pending' NOT NULL,
	"reservation_id" uuid,
	"cutter_id" uuid,
	"taken_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_units_state_check" CHECK ("stock_units"."state" in ('pending', 'free', 'reserved', 'cutting', 'issued', 'used_up', 'not_received', 'cancelled')),
	CONSTRAINT "stock_units_weight_check" CHECK ("stock_units"."current_weight_kg" >= 0 and "stock_units"."declared_weight_kg" > 0),
	CONSTRAINT "stock_units_initial_check" CHECK ("stock_units"."initial_weight_kg" is null or "stock_units"."initial_weight_kg" > 0),
	CONSTRAINT "stock_units_reserved_check" CHECK (("stock_units"."state" = 'reserved') = ("stock_units"."reservation_id" is not null)),
	CONSTRAINT "stock_units_cutting_check" CHECK (("stock_units"."state" = 'cutting') = ("stock_units"."cutter_id" is not null)),
	CONSTRAINT "stock_units_zero_check" CHECK ("stock_units"."state" not in ('free', 'reserved', 'cutting') or "stock_units"."current_weight_kg" > 0)
);
--> statement-breakpoint
ALTER TABLE "receipt_groups" ADD CONSTRAINT "receipt_groups_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_groups" ADD CONSTRAINT "receipt_groups_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_groups" ADD CONSTRAINT "receipt_groups_format_id_product_formats_id_fk" FOREIGN KEY ("format_id") REFERENCES "public"."product_formats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_format_id_product_formats_id_fk" FOREIGN KEY ("format_id") REFERENCES "public"."product_formats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_corrections" ADD CONSTRAINT "stock_corrections_unit_id_stock_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."stock_units"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_corrections" ADD CONSTRAINT "stock_corrections_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_corrections" ADD CONSTRAINT "stock_corrections_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_unit_id_stock_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."stock_units"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_reservation_id_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_units" ADD CONSTRAINT "stock_units_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_units" ADD CONSTRAINT "stock_units_format_id_product_formats_id_fk" FOREIGN KEY ("format_id") REFERENCES "public"."product_formats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_units" ADD CONSTRAINT "stock_units_manufacturer_id_manufacturers_id_fk" FOREIGN KEY ("manufacturer_id") REFERENCES "public"."manufacturers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_units" ADD CONSTRAINT "stock_units_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_units" ADD CONSTRAINT "stock_units_group_id_receipt_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."receipt_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_units" ADD CONSTRAINT "stock_units_cutter_id_users_id_fk" FOREIGN KEY ("cutter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipt_groups_receipt_idx" ON "receipt_groups" USING btree ("receipt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_number_key" ON "receipts" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_idempotency_key" ON "receipts" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "reservations_idempotency_key" ON "reservations" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "reservations_group_idx" ON "reservations" USING btree ("product_id","format_id","status");--> statement-breakpoint
CREATE INDEX "stock_corrections_status_idx" ON "stock_corrections" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_corrections_pending_key" ON "stock_corrections" USING btree ("unit_id") WHERE "stock_corrections"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "stock_movements_unit_idx" ON "stock_movements" USING btree ("unit_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_units_number_key" ON "stock_units" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_units_factory_key" ON "stock_units" USING btree ("manufacturer_id","factory_number") WHERE "stock_units"."factory_number" is not null and "stock_units"."state" not in ('cancelled', 'not_received');--> statement-breakpoint
CREATE INDEX "stock_units_group_idx" ON "stock_units" USING btree ("product_id","format_id","state");--> statement-breakpoint
CREATE INDEX "stock_units_reservation_idx" ON "stock_units" USING btree ("reservation_id");--> statement-breakpoint
CREATE INDEX "stock_units_receipt_idx" ON "stock_units" USING btree ("receipt_id");--> statement-breakpoint
ALTER TABLE "stock_units" ADD CONSTRAINT "stock_units_reservation_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."reservations"("id");--> statement-breakpoint
-- История движений только добавляется; рулоны, поступления, резервы и корректировки не удаляются.
CREATE TRIGGER "stock_movements_append_only" BEFORE UPDATE OR DELETE ON "stock_movements" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "stock_units_no_delete" BEFORE DELETE ON "stock_units" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "receipts_no_delete" BEFORE DELETE ON "receipts" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "reservations_no_delete" BEFORE DELETE ON "reservations" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "stock_corrections_no_delete" BEFORE DELETE ON "stock_corrections" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
-- Каждое движение продолжает предыдущее: вес после = прежний вес + изменение (ТЗ: «нет расхождений»).
CREATE FUNCTION "stock_movement_chain"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev numeric(12,1);
BEGIN
	SELECT weight_after_kg INTO prev FROM stock_movements WHERE unit_id = NEW.unit_id ORDER BY id DESC LIMIT 1;
	IF coalesce(prev, 0) + NEW.delta_kg <> NEW.weight_after_kg THEN
		RAISE EXCEPTION 'Движение рулона не сходится: было %, изменение %, после %', coalesce(prev, 0), NEW.delta_kg, NEW.weight_after_kg
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "stock_movements_chain" BEFORE INSERT ON "stock_movements" FOR EACH ROW EXECUTE FUNCTION "stock_movement_chain"();--> statement-breakpoint
-- При завершении транзакции вес каждого изменённого рулона равен весу после последнего движения.
CREATE FUNCTION "stock_unit_balance"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE last numeric(12,1);
BEGIN
	SELECT weight_after_kg INTO last FROM stock_movements WHERE unit_id = NEW.id ORDER BY id DESC LIMIT 1;
	IF coalesce(last, 0) <> (SELECT current_weight_kg FROM stock_units WHERE id = NEW.id) THEN
		RAISE EXCEPTION 'Остаток рулона % не совпадает с историей движений', NEW.number USING ERRCODE = 'check_violation';
	END IF;
	RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "stock_units_balance" AFTER INSERT OR UPDATE ON "stock_units" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "stock_unit_balance"();
