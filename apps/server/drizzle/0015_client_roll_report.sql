-- Целый рулон с резкой при отмене и «Закрыть по факту» (13 ноября 2026), docs/27:
-- статус заказа «Закрывается» (closing) — ждём резчика; запись резки «рулон клиента» (kind = client_roll) без времени
-- начала резки (неизвестно), с временем и автором ввода остатка; отметка позиции «рулоны подтверждены» (кто, когда).
-- Существующие строки не меняются: прежние записи резки получают kind = take, время взятия у них сохраняется.
ALTER TABLE "orders" DROP CONSTRAINT "orders_status_check";--> statement-breakpoint
ALTER TABLE "roll_cuts" ALTER COLUMN "taken_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "roll_report_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_lines" ADD COLUMN "roll_report_by" uuid;--> statement-breakpoint
ALTER TABLE "roll_cuts" ADD COLUMN "kind" text DEFAULT 'take' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_roll_report_by_users_id_fk" FOREIGN KEY ("roll_report_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_lines" ADD CONSTRAINT "order_lines_roll_report_check" CHECK (("order_lines"."roll_report_at" is null) = ("order_lines"."roll_report_by" is null) and ("order_lines"."roll_report_at" is null or ("order_lines"."kind" = 'rolls' and "order_lines"."sheet_width_cm" is not null)));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_status_check" CHECK ("orders"."status" in ('placed', 'in_workshop', 'ready', 'partially_issued', 'issued', 'closed', 'closing', 'cancelling', 'cancelled'));--> statement-breakpoint
ALTER TABLE "roll_cuts" ADD CONSTRAINT "roll_cuts_kind_check" CHECK ("roll_cuts"."kind" in ('take', 'client_roll') and ("roll_cuts"."kind" = 'client_roll' or "roll_cuts"."taken_at" is not null)
          and ("roll_cuts"."kind" = 'take' or ("roll_cuts"."taken_at" is null and "roll_cuts"."returned_at" is not null)));