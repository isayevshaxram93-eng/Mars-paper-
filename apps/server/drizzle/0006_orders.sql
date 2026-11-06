CREATE TABLE "order_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by_id" uuid,
	"type" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"product_id" uuid NOT NULL,
	"format_id" uuid NOT NULL,
	"pick" text,
	"unit_count" integer,
	"sheet_width_cm" numeric(6, 1),
	"sheet_length_cm" numeric(6, 1),
	"sheets" integer,
	"theoretical_kg" numeric(12, 3),
	"actual_kg" numeric(12, 1),
	"weighed_at" timestamp with time zone,
	"weighed_by" uuid,
	"base_price" bigint NOT NULL,
	"max_discount" bigint NOT NULL,
	"min_price" bigint,
	"discount" bigint DEFAULT 0 NOT NULL,
	"price" bigint NOT NULL,
	"floor" bigint NOT NULL,
	"needs_approval" boolean DEFAULT false NOT NULL,
	"sum" bigint DEFAULT 0 NOT NULL,
	"reservation_id" uuid,
	"state" text DEFAULT 'open' NOT NULL,
	"issued_at" timestamp with time zone,
	"issued_by" uuid,
	CONSTRAINT "order_lines_kind_check" CHECK ("order_lines"."kind" in ('rolls', 'sheets', 'packs')),
	CONSTRAINT "order_lines_state_check" CHECK ("order_lines"."state" in ('open', 'issued', 'cancelled', 'replaced')),
	CONSTRAINT "order_lines_pick_check" CHECK (("order_lines"."kind" = 'sheets') = ("order_lines"."pick" is null) and ("order_lines"."pick" is null or "order_lines"."pick" in ('manual', 'auto'))),
	CONSTRAINT "order_lines_sheets_check" CHECK (("order_lines"."kind" = 'sheets') = ("order_lines"."sheets" is not null and "order_lines"."sheet_width_cm" is not null and "order_lines"."sheet_length_cm" is not null and "order_lines"."theoretical_kg" is not null)),
	CONSTRAINT "order_lines_sheets_positive" CHECK ("order_lines"."sheets" is null or "order_lines"."sheets" > 0),
	CONSTRAINT "order_lines_actual_check" CHECK ("order_lines"."actual_kg" is null or ("order_lines"."kind" = 'sheets' and "order_lines"."actual_kg" > 0)),
	CONSTRAINT "order_lines_money_check" CHECK ("order_lines"."price" > 0 and "order_lines"."discount" >= 0 and "order_lines"."sum" >= 0 and "order_lines"."price" = "order_lines"."base_price" - "order_lines"."discount")
);
--> statement-breakpoint
CREATE TABLE "order_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by" uuid,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text,
	CONSTRAINT "order_requests_kind_check" CHECK ("order_requests"."kind" in ('price', 'change')),
	CONSTRAINT "order_requests_status_check" CHECK ("order_requests"."status" in ('pending', 'approved', 'rejected', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"client_id" uuid NOT NULL,
	"manager_id" uuid NOT NULL,
	"status" text DEFAULT 'placed' NOT NULL,
	"approval" text DEFAULT 'none' NOT NULL,
	"approval_note" text,
	"urgent" boolean DEFAULT false NOT NULL,
	"note" text,
	"reserve_days" integer DEFAULT 3 NOT NULL,
	"total" bigint DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"workshop_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	CONSTRAINT "orders_status_check" CHECK ("orders"."status" in ('placed', 'in_workshop', 'ready', 'partially_issued', 'issued', 'closed', 'cancelled')),
	CONSTRAINT "orders_approval_check" CHECK ("orders"."approval" in ('none', 'pending', 'approved', 'rejected')),
	CONSTRAINT "orders_days_check" CHECK ("orders"."reserve_days" in (1, 3, 7)),
	CONSTRAINT "orders_total_check" CHECK ("orders"."total" >= 0),
	CONSTRAINT "orders_cancel_check" CHECK (("orders"."status" = 'cancelled') = ("orders"."cancel_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "roll_cut_lines" (
	"cut_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"share_kg" numeric(12, 1),
	CONSTRAINT "roll_cut_lines_cut_id_line_id_pk" PRIMARY KEY("cut_id","line_id"),
	CONSTRAINT "roll_cut_lines_share_check" CHECK ("roll_cut_lines"."share_kg" is null or "roll_cut_lines"."share_kg" >= 0)
);
--> statement-breakpoint
CREATE TABLE "roll_cuts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"unit_id" uuid NOT NULL,
	"cutter_id" uuid NOT NULL,
	"before_kg" numeric(12, 1) NOT NULL,
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	"remainder_kg" numeric(12, 1),
	"used_kg" numeric(12, 1),
	"extra_kg" numeric(12, 1),
	"returned_at" timestamp with time zone,
	CONSTRAINT "roll_cuts_return_check" CHECK (("roll_cuts"."returned_at" is null) = ("roll_cuts"."remainder_kg" is null) and ("roll_cuts"."returned_at" is null) = ("roll_cuts"."used_kg" is null)
          and ("roll_cuts"."used_kg" is null or ("roll_cuts"."used_kg" >= 0 and "roll_cuts"."used_kg" + "roll_cuts"."remainder_kg" = "roll_cuts"."before_kg")))
);
--> statement-breakpoint
ALTER TABLE "reservations" DROP CONSTRAINT "reservations_status_check";--> statement-breakpoint
ALTER TABLE "reservations" DROP CONSTRAINT "reservations_weight_check";--> statement-breakpoint
ALTER TABLE "reservations" ALTER COLUMN "expires_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "order_id" uuid;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_format_id_product_formats_id_fk" FOREIGN KEY ("format_id") REFERENCES "public"."product_formats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_weighed_by_users_id_fk" FOREIGN KEY ("weighed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_reservation_id_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_requests" ADD CONSTRAINT "order_requests_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_requests" ADD CONSTRAINT "order_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_requests" ADD CONSTRAINT "order_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_manager_id_users_id_fk" FOREIGN KEY ("manager_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roll_cut_lines" ADD CONSTRAINT "roll_cut_lines_cut_id_roll_cuts_id_fk" FOREIGN KEY ("cut_id") REFERENCES "public"."roll_cuts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roll_cut_lines" ADD CONSTRAINT "roll_cut_lines_line_id_order_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roll_cuts" ADD CONSTRAINT "roll_cuts_unit_id_stock_units_id_fk" FOREIGN KEY ("unit_id") REFERENCES "public"."stock_units"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roll_cuts" ADD CONSTRAINT "roll_cuts_cutter_id_users_id_fk" FOREIGN KEY ("cutter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_events_order_idx" ON "order_events" USING btree ("order_id","id");--> statement-breakpoint
CREATE INDEX "order_lines_order_idx" ON "order_lines" USING btree ("order_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "order_lines_reservation_key" ON "order_lines" USING btree ("reservation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_requests_pending_key" ON "order_requests" USING btree ("order_id","kind") WHERE "order_requests"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "orders_number_key" ON "orders" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_idempotency_key" ON "orders" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "orders_manager_idx" ON "orders" USING btree ("manager_id","created_at");--> statement-breakpoint
CREATE INDEX "orders_client_idx" ON "orders" USING btree ("client_id","created_at");--> statement-breakpoint
CREATE INDEX "orders_status_idx" ON "orders" USING btree ("status");--> statement-breakpoint
CREATE INDEX "roll_cut_lines_line_idx" ON "roll_cut_lines" USING btree ("line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "roll_cuts_open_key" ON "roll_cuts" USING btree ("unit_id") WHERE "roll_cuts"."returned_at" is null;--> statement-breakpoint
CREATE INDEX "reservations_order_idx" ON "reservations" USING btree ("order_id");--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_status_check" CHECK ("reservations"."status" in ('active', 'issued', 'done', 'cancelled'));--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_weight_check" CHECK (("reservations"."kind" = 'weight') = ("reservations"."weight_kg" is not null) and ("reservations"."weight_kg" is null or "reservations"."weight_kg" >= 0));--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id");--> statement-breakpoint
-- Заказы, позиции, запросы и резки не удаляются (№84); история заказа и долей расхода только дополняется.
CREATE TRIGGER "orders_no_delete" BEFORE DELETE ON "orders" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "order_lines_no_delete" BEFORE DELETE ON "order_lines" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "order_requests_no_delete" BEFORE DELETE ON "order_requests" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "order_events_append_only" BEFORE UPDATE OR DELETE ON "order_events" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "roll_cuts_no_delete" BEFORE DELETE ON "roll_cuts" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "roll_cut_lines_no_delete" BEFORE DELETE ON "roll_cut_lines" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
-- Доля расхода записывается один раз — при вводе остатка (З6-2): потом её не переписать.
CREATE FUNCTION "roll_cut_share_once"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.share_kg IS NOT NULL OR OLD.cut_id <> NEW.cut_id OR OLD.line_id <> NEW.line_id THEN
		RAISE EXCEPTION 'Доля расхода рулона уже записана' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "roll_cut_lines_share_once" BEFORE UPDATE ON "roll_cut_lines" FOR EACH ROW EXECUTE FUNCTION "roll_cut_share_once"();--> statement-breakpoint
-- Возврат рулона записывается один раз.
CREATE FUNCTION "roll_cut_return_once"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.returned_at IS NOT NULL OR OLD.unit_id <> NEW.unit_id OR OLD.before_kg <> NEW.before_kg OR OLD.cutter_id <> NEW.cutter_id THEN
		RAISE EXCEPTION 'Резка рулона уже завершена' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "roll_cuts_return_once" BEFORE UPDATE ON "roll_cuts" FOR EACH ROW EXECUTE FUNCTION "roll_cut_return_once"();
