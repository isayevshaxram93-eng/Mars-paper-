CREATE TABLE "client_access_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"manager_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"target_manager_id" uuid,
	"client_id" uuid,
	"can_edit" boolean DEFAULT false NOT NULL,
	"one_time" boolean DEFAULT false NOT NULL,
	"granted_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "client_access_grants_scope_check" CHECK ("client_access_grants"."scope" in ('all','manager','client')),
	CONSTRAINT "client_access_grants_target_check" CHECK (("client_access_grants"."scope" = 'all' and "client_access_grants"."target_manager_id" is null and "client_access_grants"."client_id" is null)
       or ("client_access_grants"."scope" = 'manager' and "client_access_grants"."target_manager_id" is not null and "client_access_grants"."client_id" is null)
       or ("client_access_grants"."scope" = 'client' and "client_access_grants"."client_id" is not null and "client_access_grants"."target_manager_id" is null)),
	CONSTRAINT "client_access_grants_one_time_check" CHECK (not "client_access_grants"."one_time" or "client_access_grants"."scope" = 'client')
);
--> statement-breakpoint
CREATE TABLE "client_access_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"comment" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_access_requests_status_check" CHECK ("client_access_requests"."status" in ('pending','one_time','transfer','refuse'))
);
--> statement-breakpoint
CREATE TABLE "client_assignments" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"client_id" uuid NOT NULL,
	"branch_id" uuid,
	"from_manager_id" uuid,
	"to_manager_id" uuid,
	"by_id" uuid,
	"reason" text
);
--> statement-breakpoint
CREATE TABLE "client_branches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"name" text NOT NULL,
	"address" text,
	"responsible_manager_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_branches_name_check" CHECK (length(btrim("client_branches"."name")) between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "client_calls" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"client_id" uuid NOT NULL,
	"by_id" uuid,
	"result" text NOT NULL,
	"comment" text,
	"next_contact_date" date,
	CONSTRAINT "client_calls_result_check" CHECK ("client_calls"."result" in ('plans_order','competitor','no_need','other')),
	CONSTRAINT "client_calls_other_check" CHECK ("client_calls"."result" <> 'other' or length(btrim(coalesce("client_calls"."comment", ''))) > 0)
);
--> statement-breakpoint
CREATE TABLE "client_contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"branch_id" uuid,
	"full_name" text NOT NULL,
	"position" text,
	"phone" text,
	"roles" text[] DEFAULT '{}'::text[] NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_contacts_name_check" CHECK (length(btrim("client_contacts"."full_name")) between 1 and 200),
	CONSTRAINT "client_contacts_phone_check" CHECK ("client_contacts"."phone" is null or "client_contacts"."phone" ~ '^[0-9]{9,15}$'),
	CONSTRAINT "client_contacts_roles_check" CHECK ("client_contacts"."roles" <@ array['orders','payment','receiving']::text[])
);
--> statement-breakpoint
CREATE TABLE "client_drivers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"full_name" text NOT NULL,
	"phone" text,
	"vehicle_plate" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_drivers_name_check" CHECK (length(btrim("client_drivers"."full_name")) between 1 and 200),
	CONSTRAINT "client_drivers_phone_check" CHECK ("client_drivers"."phone" is null or "client_drivers"."phone" ~ '^[0-9]{9,15}$')
);
--> statement-breakpoint
CREATE TABLE "clients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"name_norm" text NOT NULL,
	"phone" text NOT NULL,
	"inn" text,
	"address" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"reject_reason" text,
	"responsible_manager_id" uuid,
	"requested_by" uuid,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"active_since" timestamp with time zone,
	"last_purchase_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "clients_status_check" CHECK ("clients"."status" in ('pending','active','rejected')),
	CONSTRAINT "clients_name_check" CHECK (length(btrim("clients"."name")) between 2 and 200 and length("clients"."name_norm") > 0),
	CONSTRAINT "clients_phone_check" CHECK ("clients"."phone" ~ '^[0-9]{9,15}$'),
	CONSTRAINT "clients_inn_check" CHECK ("clients"."inn" is null or "clients"."inn" ~ '^([0-9]{9}|[0-9]{14})$'),
	CONSTRAINT "clients_active_manager_check" CHECK ("clients"."status" <> 'active' or "clients"."responsible_manager_id" is not null),
	CONSTRAINT "clients_version_check" CHECK ("clients"."version" > 0)
);
--> statement-breakpoint
ALTER TABLE "client_access_grants" ADD CONSTRAINT "client_access_grants_manager_id_users_id_fk" FOREIGN KEY ("manager_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_grants" ADD CONSTRAINT "client_access_grants_target_manager_id_users_id_fk" FOREIGN KEY ("target_manager_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_grants" ADD CONSTRAINT "client_access_grants_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_grants" ADD CONSTRAINT "client_access_grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_requests" ADD CONSTRAINT "client_access_requests_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_requests" ADD CONSTRAINT "client_access_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_access_requests" ADD CONSTRAINT "client_access_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_assignments" ADD CONSTRAINT "client_assignments_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_assignments" ADD CONSTRAINT "client_assignments_branch_id_client_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."client_branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_assignments" ADD CONSTRAINT "client_assignments_from_manager_id_users_id_fk" FOREIGN KEY ("from_manager_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_assignments" ADD CONSTRAINT "client_assignments_to_manager_id_users_id_fk" FOREIGN KEY ("to_manager_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_assignments" ADD CONSTRAINT "client_assignments_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_branches" ADD CONSTRAINT "client_branches_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_branches" ADD CONSTRAINT "client_branches_responsible_manager_id_users_id_fk" FOREIGN KEY ("responsible_manager_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_calls" ADD CONSTRAINT "client_calls_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_calls" ADD CONSTRAINT "client_calls_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_contacts" ADD CONSTRAINT "client_contacts_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_contacts" ADD CONSTRAINT "client_contacts_branch_id_client_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."client_branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_drivers" ADD CONSTRAINT "client_drivers_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clients" ADD CONSTRAINT "clients_responsible_manager_id_users_id_fk" FOREIGN KEY ("responsible_manager_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clients" ADD CONSTRAINT "clients_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clients" ADD CONSTRAINT "clients_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "client_access_grants_manager_idx" ON "client_access_grants" USING btree ("manager_id");--> statement-breakpoint
CREATE UNIQUE INDEX "client_access_requests_pending_key" ON "client_access_requests" USING btree ("client_id","requested_by") WHERE "client_access_requests"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "client_assignments_client_idx" ON "client_assignments" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "client_branches_client_idx" ON "client_branches" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "client_branches_manager_idx" ON "client_branches" USING btree ("responsible_manager_id");--> statement-breakpoint
CREATE INDEX "client_calls_client_idx" ON "client_calls" USING btree ("client_id","at");--> statement-breakpoint
CREATE INDEX "client_contacts_client_idx" ON "client_contacts" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "client_contacts_phone_idx" ON "client_contacts" USING btree ("phone");--> statement-breakpoint
CREATE INDEX "client_drivers_client_idx" ON "client_drivers" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "clients_name_norm_key" ON "clients" USING btree ("name_norm") WHERE "clients"."status" <> 'rejected';--> statement-breakpoint
CREATE UNIQUE INDEX "clients_phone_key" ON "clients" USING btree ("phone") WHERE "clients"."status" <> 'rejected';--> statement-breakpoint
CREATE UNIQUE INDEX "clients_inn_key" ON "clients" USING btree ("inn") WHERE "clients"."status" <> 'rejected' and "clients"."inn" is not null;--> statement-breakpoint
CREATE INDEX "clients_manager_idx" ON "clients" USING btree ("responsible_manager_id");--> statement-breakpoint
-- История передач клиентов (№26) и записи разговоров (№86) только добавляются.
CREATE FUNCTION "history_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	RAISE EXCEPTION 'История нельзя изменять или удалять (%)', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "client_assignments_append_only" BEFORE UPDATE OR DELETE ON "client_assignments" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
CREATE TRIGGER "client_calls_append_only" BEFORE UPDATE OR DELETE ON "client_calls" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();--> statement-breakpoint
-- Клиентов не удаляет никто: ошибочную заявку отклоняют, остальное хранится (защита от случайного удаления).
CREATE TRIGGER "clients_no_delete" BEFORE DELETE ON "clients" FOR EACH ROW EXECUTE FUNCTION "history_append_only"();
