-- Дополнительные доработки Этапа 1 (12 ноября 2026), docs/23: главный менеджер отменяет свой запрос на возврат
-- до решения владельца (статус cancelled; кто, когда и причина — в decided_by, decided_at, decision_note).
-- Существующие строки не меняются.
ALTER TABLE "refunds" DROP CONSTRAINT "refunds_status_check";--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_status_check" CHECK ("refunds"."status" in ('requested', 'approved', 'rejected', 'paid', 'reversed', 'cancelled') and ("refunds"."status" <> 'paid' or "refunds"."method" is not null) and ("refunds"."status" = 'reversed') = ("refunds"."reverse_reason" is not null) and ("refunds"."status" <> 'cancelled' or ("refunds"."decision_note" is not null and "refunds"."decided_by" = "refunds"."requested_by")));