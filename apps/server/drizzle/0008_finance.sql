CREATE TABLE "payment_allocations" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by_id" uuid,
	CONSTRAINT "payment_allocations_check" CHECK (("payment_allocations"."kind" = 'apply' and "payment_allocations"."amount" > 0) or ("payment_allocations"."kind" = 'return' and "payment_allocations"."amount" < 0))
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"client_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"method" text NOT NULL,
	"note" text,
	"status" text DEFAULT 'posted' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"received_by" uuid NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"idempotency_key" text,
	CONSTRAINT "payments_amount_check" CHECK ("payments"."amount" > 0),
	CONSTRAINT "payments_method_check" CHECK ("payments"."method" in ('cash', 'bank', 'card')),
	CONSTRAINT "payments_status_check" CHECK ("payments"."status" in ('posted', 'cancelled') and ("payments"."status" = 'cancelled') = ("payments"."cancel_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"client_id" uuid NOT NULL,
	"amount" bigint NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"method" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by" uuid,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text,
	"paid_at" timestamp with time zone,
	"paid_by" uuid,
	"idempotency_key" text,
	CONSTRAINT "refunds_amount_check" CHECK ("refunds"."amount" > 0),
	CONSTRAINT "refunds_status_check" CHECK ("refunds"."status" in ('requested', 'approved', 'rejected', 'paid') and ("refunds"."status" = 'paid') = ("refunds"."method" is not null)),
	CONSTRAINT "refunds_method_check" CHECK ("refunds"."method" is null or "refunds"."method" in ('cash', 'bank', 'card'))
);
--> statement-breakpoint
ALTER TABLE "order_lines" DROP CONSTRAINT "order_lines_sheets_check";--> statement-breakpoint
ALTER TABLE "order_lines" DROP CONSTRAINT "order_lines_fact_check";--> statement-breakpoint
ALTER TABLE "order_requests" DROP CONSTRAINT "order_requests_kind_check";--> statement-breakpoint
ALTER TABLE "sheet_batch_moves" DROP CONSTRAINT "sheet_batch_moves_type_check";--> statement-breakpoint
ALTER TABLE "sheet_batches" DROP CONSTRAINT "sheet_batches_status_check";--> statement-breakpoint
ALTER TABLE "clients" ADD COLUMN "credit_limit" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "clients" ADD COLUMN "credit_days" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "batch_sheets" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "cut_theoretical_kg" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "made_before" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "made_before_kg" numeric(12, 1) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "credit" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "credit_days" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "credit_by" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD COLUMN "format_id" uuid;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD COLUMN "reserved_line_id" uuid;--> statement-breakpoint
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_received_by_users_id_fk" FOREIGN KEY ("received_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_paid_by_users_id_fk" FOREIGN KEY ("paid_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_allocations_order_idx" ON "payment_allocations" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "payment_allocations_client_idx" ON "payment_allocations" USING btree ("client_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_number_key" ON "payments" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_idempotency_key" ON "payments" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "payments_client_idx" ON "payments" USING btree ("client_id","received_at");--> statement-breakpoint
CREATE INDEX "payments_received_idx" ON "payments" USING btree ("received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_number_key" ON "refunds" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_idempotency_key" ON "refunds" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "refunds_client_idx" ON "refunds" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "refunds_status_idx" ON "refunds" USING btree ("status");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_credit_by_users_id_fk" FOREIGN KEY ("credit_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_format_id_product_formats_id_fk" FOREIGN KEY ("format_id") REFERENCES "public"."product_formats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_reserved_line_id_order_lines_id_fk" FOREIGN KEY ("reserved_line_id") REFERENCES "public"."order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_sheets_check" CHECK (("order_lines"."kind" = 'sheets') = ("order_lines"."sheets" is not null and "order_lines"."theoretical_kg" is not null) and ("order_lines"."kind" = 'packs') <= ("order_lines"."sheet_width_cm" is null) and ("order_lines"."sheet_width_cm" is null) = ("order_lines"."sheet_length_cm" is null) and ("order_lines"."kind" <> 'sheets' or "order_lines"."sheet_width_cm" is not null));--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_fact_check" CHECK (("order_lines"."kind" = 'sheets') = ("order_lines"."billed_kg" is not null and "order_lines"."billed_sheets" is not null)
          and ("order_lines"."fact_state" is null or "order_lines"."fact_state" in ('none', 'weight_recheck', 'weight_confirm', 'count_agree', 'ok'))
          and (("order_lines"."kind" = 'sheets') <= ("order_lines"."fact_state" is not null))
          and ("order_lines"."kind" <> 'rolls' or ("order_lines"."fact_state" is not null) = ("order_lines"."sheet_width_cm" is not null))
          and ("order_lines"."actual_sheets" is null or "order_lines"."actual_sheets" > 0) and ("order_lines"."billed_sheets" is null or "order_lines"."billed_sheets" > 0)
          and "order_lines"."batch_sheets" >= 0 and "order_lines"."made_before" >= 0 and ("order_lines"."sheets" is null or "order_lines"."batch_sheets" <= "order_lines"."sheets"));--> statement-breakpoint
ALTER TABLE "order_requests" ADD CONSTRAINT "order_requests_kind_check" CHECK ("order_requests"."kind" in ('price', 'change', 'credit'));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_credit_check" CHECK ("orders"."credit" in ('none', 'requested', 'approved', 'rejected') and ("orders"."credit_days" is null or "orders"."credit_days" between 0 and 365));--> statement-breakpoint
ALTER TABLE "sheet_batch_moves" ADD CONSTRAINT "sheet_batch_moves_type_check" CHECK ("sheet_batch_moves"."type" in ('receipt', 'reserve', 'release', 'issue'));--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_status_check" CHECK ("sheet_batches"."status" in ('available', 'reserved', 'sold') and ("sheet_batches"."status" = 'available') = ("sheet_batches"."reserved_line_id" is null));--> statement-breakpoint
-- Резерв части на резку = теоретический вес (решение 3); до смешанных заказов вся позиция режется.
UPDATE "order_lines" SET "cut_theoretical_kg" = "theoretical_kg" WHERE "kind" = 'sheets';--> statement-breakpoint
UPDATE "sheet_batches" b SET "format_id" = l."format_id" FROM "order_lines" l WHERE l."id" = b."line_id";--> statement-breakpoint
CREATE TRIGGER "payments_no_delete" BEFORE DELETE ON "payments" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "payment_allocations_append_only" BEFORE UPDATE OR DELETE ON "payment_allocations" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "refunds_no_delete" BEFORE DELETE ON "refunds" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
-- Сумма оплаты не переписывается: отмена — только отметкой с причиной (№19).
CREATE FUNCTION "payment_amount_fixed"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."amount" <> OLD."amount" OR NEW."client_id" <> OLD."client_id" OR NEW."method" <> OLD."method" OR (OLD."status" = 'cancelled') THEN
    RAISE EXCEPTION 'Оплату нельзя изменить: только отменить с причиной';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "payments_amount_fixed" BEFORE UPDATE ON "payments" FOR EACH ROW EXECUTE FUNCTION "payment_amount_fixed"();
--> statement-breakpoint
-- Факт сверки вводится и для рулона с резкой (решения 5, 6).
ALTER TABLE "order_lines" DROP CONSTRAINT "order_lines_actual_check";--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_actual_check" CHECK ("order_lines"."actual_kg" is null or (("order_lines"."kind" = 'sheets' or "order_lines"."sheet_width_cm" is not null) and "order_lines"."actual_kg" > 0));
