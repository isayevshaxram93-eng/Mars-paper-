CREATE TABLE "backups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"by_id" uuid,
	"file" text,
	"bytes" bigint,
	"sha256" text,
	"error" text,
	"mirror_status" text DEFAULT 'none' NOT NULL,
	"mirror_path" text,
	"mirror_error" text,
	"verify_status" text DEFAULT 'none' NOT NULL,
	"verified_at" timestamp with time zone,
	"verify_error" text,
	CONSTRAINT "backups_kind_check" CHECK ("backups"."kind" in ('auto', 'manual')),
	CONSTRAINT "backups_status_check" CHECK ("backups"."status" in ('running', 'ok', 'failed')),
	CONSTRAINT "backups_mirror_check" CHECK ("backups"."mirror_status" in ('none', 'ok', 'failed')),
	CONSTRAINT "backups_verify_check" CHECK ("backups"."verify_status" in ('none', 'running', 'ok', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "client_reminders" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"client_id" uuid NOT NULL,
	"by_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"contact_id" uuid,
	"phone" text NOT NULL,
	"locale" text NOT NULL,
	"text" text NOT NULL,
	"debt" bigint NOT NULL,
	"status" text DEFAULT 'opened' NOT NULL,
	CONSTRAINT "client_reminders_status_check" CHECK ("client_reminders"."status" = 'opened')
);
--> statement-breakpoint
CREATE TABLE "delegations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"note" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"revoke_reason" text,
	CONSTRAINT "delegations_period_check" CHECK ("delegations"."ends_at" > "delegations"."starts_at"),
	CONSTRAINT "delegations_revoke_check" CHECK (("delegations"."revoked_at" is null) = ("delegations"."revoke_reason" is null))
);
--> statement-breakpoint
CREATE TABLE "invoice_orders" (
	"invoice_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "invoice_orders_invoice_id_order_id_pk" PRIMARY KEY("invoice_id","order_id")
);
--> statement-breakpoint
CREATE TABLE "invoice_versions" (
	"invoice_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text NOT NULL,
	"total" bigint NOT NULL,
	"content" jsonb NOT NULL,
	CONSTRAINT "invoice_versions_invoice_id_version_pk" PRIMARY KEY("invoice_id","version")
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"year" integer NOT NULL,
	"seq" integer NOT NULL,
	"client_id" uuid NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"requisites" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idempotency_key" text,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	CONSTRAINT "invoices_status_check" CHECK ("invoices"."status" in ('active', 'cancelled')),
	CONSTRAINT "invoices_cancel_check" CHECK (("invoices"."status" = 'cancelled') = ("invoices"."cancel_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "waybill_corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"waybill_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"number" text NOT NULL,
	"old_values" jsonb NOT NULL,
	"new_values" jsonb NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	CONSTRAINT "waybill_corrections_status_check" CHECK ("waybill_corrections"."status" in ('pending', 'approved', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "waybill_lines" (
	"waybill_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"label" text NOT NULL,
	"format" text NOT NULL,
	"units" jsonb NOT NULL,
	"weight_kg" numeric(14, 3),
	"sheets" integer,
	"packs" integer,
	"price_unit" text NOT NULL,
	"price" bigint NOT NULL,
	"sum" bigint NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "waybill_lines_waybill_id_line_id_pk" PRIMARY KEY("waybill_id","line_id")
);
--> statement-breakpoint
CREATE TABLE "waybills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"client_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"driver_id" uuid,
	"driver_name" text NOT NULL,
	"driver_phone" text NOT NULL,
	"driver_plate" text NOT NULL,
	"note" text,
	"requisites" jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idempotency_key" text,
	"returned_kind" text,
	"returned_note" text,
	"returned_by" uuid,
	"returned_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"issued_by" uuid,
	"issued_at" timestamp with time zone,
	"signed_copy" boolean DEFAULT false NOT NULL,
	"blocked_at" timestamp with time zone,
	"blocked_info" jsonb,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "waybills_status_check" CHECK ("waybills"."status" in ('draft', 'returned', 'issued', 'cancelled')),
	CONSTRAINT "waybills_returned_check" CHECK ("waybills"."returned_kind" is null or "waybills"."returned_kind" in ('no_goods', 'damaged', 'wrong_goods', 'other')),
	CONSTRAINT "waybills_issued_check" CHECK ("waybills"."status" <> 'issued' or ("waybills"."signed_copy" and "waybills"."issued_by" is not null and "waybills"."issued_at" is not null and "waybills"."issued_by" <> "waybills"."created_by")),
	CONSTRAINT "waybills_cancel_check" CHECK (("waybills"."status" = 'cancelled') = ("waybills"."cancel_reason" is not null)),
	CONSTRAINT "waybills_driver_check" CHECK (length(btrim("waybills"."driver_name")) between 1 and 200 and "waybills"."driver_phone" ~ '^[0-9]{9,15}$' and length(btrim("waybills"."driver_plate")) between 2 and 20)
);
--> statement-breakpoint
ALTER TABLE "order_requests" DROP CONSTRAINT "order_requests_kind_check";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "closed_by" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "close_reason" text;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_reminders" ADD CONSTRAINT "client_reminders_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_reminders" ADD CONSTRAINT "client_reminders_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_reminders" ADD CONSTRAINT "client_reminders_contact_id_client_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."client_contacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_orders" ADD CONSTRAINT "invoice_orders_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_orders" ADD CONSTRAINT "invoice_orders_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_versions" ADD CONSTRAINT "invoice_versions_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybill_corrections" ADD CONSTRAINT "waybill_corrections_waybill_id_waybills_id_fk" FOREIGN KEY ("waybill_id") REFERENCES "public"."waybills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybill_corrections" ADD CONSTRAINT "waybill_corrections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybill_corrections" ADD CONSTRAINT "waybill_corrections_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybill_lines" ADD CONSTRAINT "waybill_lines_waybill_id_waybills_id_fk" FOREIGN KEY ("waybill_id") REFERENCES "public"."waybills"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybill_lines" ADD CONSTRAINT "waybill_lines_line_id_order_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."order_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybill_lines" ADD CONSTRAINT "waybill_lines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybills" ADD CONSTRAINT "waybills_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybills" ADD CONSTRAINT "waybills_driver_id_client_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."client_drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybills" ADD CONSTRAINT "waybills_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybills" ADD CONSTRAINT "waybills_returned_by_users_id_fk" FOREIGN KEY ("returned_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybills" ADD CONSTRAINT "waybills_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waybills" ADD CONSTRAINT "waybills_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "backups_started_idx" ON "backups" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "client_reminders_client_idx" ON "client_reminders" USING btree ("client_id","at");--> statement-breakpoint
CREATE INDEX "delegations_user_idx" ON "delegations" USING btree ("user_id","ends_at");--> statement-breakpoint
CREATE INDEX "invoice_orders_order_idx" ON "invoice_orders" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_number_key" ON "invoices" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_year_seq_key" ON "invoices" USING btree ("year","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_idempotency_key" ON "invoices" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "invoices_client_idx" ON "invoices" USING btree ("client_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "waybill_corrections_seq_key" ON "waybill_corrections" USING btree ("waybill_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "waybill_corrections_number_key" ON "waybill_corrections" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "waybill_corrections_pending_key" ON "waybill_corrections" USING btree ("waybill_id") WHERE "waybill_corrections"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "waybill_lines_active_key" ON "waybill_lines" USING btree ("line_id") WHERE "waybill_lines"."active";--> statement-breakpoint
CREATE INDEX "waybill_lines_order_idx" ON "waybill_lines" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "waybills_number_key" ON "waybills" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "waybills_idempotency_key" ON "waybills" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "waybills_client_idx" ON "waybills" USING btree ("client_id","created_at");--> statement-breakpoint
CREATE INDEX "waybills_status_idx" ON "waybills" USING btree ("status");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_requests" ADD CONSTRAINT "order_requests_kind_check" CHECK ("order_requests"."kind" in ('price', 'change', 'credit', 'close'));--> statement-breakpoint
-- Документы Шага 9 не удаляются; позиции накладной, версии счёта и напоминания не меняются (У9-4, У9-7, У9-14).
CREATE TRIGGER "waybills_no_delete" BEFORE DELETE ON "waybills" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "waybill_corrections_no_delete" BEFORE DELETE ON "waybill_corrections" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "invoices_no_delete" BEFORE DELETE ON "invoices" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "invoice_orders_append_only" BEFORE UPDATE OR DELETE ON "invoice_orders" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "invoice_versions_append_only" BEFORE UPDATE OR DELETE ON "invoice_versions" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "client_reminders_append_only" BEFORE UPDATE OR DELETE ON "client_reminders" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "delegations_no_delete" BEFORE DELETE ON "delegations" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
-- Позиция накладной: снимок не переписывается, меняется только признак «действует» (отмена черновика).
CREATE FUNCTION "waybill_line_fixed"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Позицию накладной удалить нельзя'; END IF;
  IF (to_jsonb(NEW) - 'active') <> (to_jsonb(OLD) - 'active') OR (NEW."active" AND NOT OLD."active") THEN
    RAISE EXCEPTION 'Позицию накладной изменить нельзя';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "waybill_lines_fixed" BEFORE UPDATE OR DELETE ON "waybill_lines" FOR EACH ROW EXECUTE FUNCTION "waybill_line_fixed"();--> statement-breakpoint
-- Выданная накладная неизменна (R-161): исправления — только документом корректировки (У9-7).
CREATE FUNCTION "waybill_issued_fixed"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" IN ('issued', 'cancelled') AND (to_jsonb(NEW) - 'version') <> (to_jsonb(OLD) - 'version') THEN
    RAISE EXCEPTION 'Выданную или отменённую накладную изменить нельзя';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "waybills_issued_fixed" BEFORE UPDATE ON "waybills" FOR EACH ROW EXECUTE FUNCTION "waybill_issued_fixed"();--> statement-breakpoint
-- У9-8: «Выдан» больше не присваивается — полностью выданные заказы закрываются (тестовые данные).
INSERT INTO "order_events" ("order_id", "by_id", "type", "data")
  SELECT o."id", NULL, 'closed', '{"migrated": true}'::jsonb FROM "orders" o WHERE o."status" = 'issued';--> statement-breakpoint
UPDATE "orders" o SET "status" = 'closed',
  "closed_at" = coalesce((SELECT max(l."issued_at") FROM "order_lines" l WHERE l."order_id" = o."id"), o."updated_at")
  WHERE o."status" = 'issued';
