-- Отмена заказа после начала резки (13 ноября 2026), docs/26: промежуточный статус «Отменяется» (cancelling)
-- с причиной отмены; нарезанные листы отменённого заказа приходят партией с источником cancelled.
-- Существующие строки не меняются.
ALTER TABLE "orders" DROP CONSTRAINT "orders_status_check";--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_cancel_check";--> statement-breakpoint
ALTER TABLE "sheet_batches" DROP CONSTRAINT "sheet_batches_source_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_status_check" CHECK ("orders"."status" in ('placed', 'in_workshop', 'ready', 'partially_issued', 'issued', 'closed', 'cancelling', 'cancelled'));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_cancel_check" CHECK (("orders"."status" in ('cancelling', 'cancelled')) = ("orders"."cancel_reason" is not null));--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_source_check" CHECK ("sheet_batches"."source" in ('surplus', 'closed', 'cancelled'));