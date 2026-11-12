-- Замечание приёмки №1 (12 ноября 2026): возврат аванса.
-- Способ возврата указывается в запросе; ошибочный возврат исправляется обратной операцией (reversed),
-- запись остаётся в истории. Существующие строки не меняются.
ALTER TABLE "refunds" DROP CONSTRAINT "refunds_status_check";--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "reversed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "reversed_by" uuid;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "reverse_reason" text;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_reversed_by_users_id_fk" FOREIGN KEY ("reversed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_status_check" CHECK ("refunds"."status" in ('requested', 'approved', 'rejected', 'paid', 'reversed') and ("refunds"."status" <> 'paid' or "refunds"."method" is not null) and ("refunds"."status" = 'reversed') = ("refunds"."reverse_reason" is not null));