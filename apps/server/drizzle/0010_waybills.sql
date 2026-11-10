DROP INDEX "sheet_batches_line_key";--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD COLUMN "source" text DEFAULT 'surplus' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "sheet_batches_line_key" ON "sheet_batches" USING btree ("line_id","source");--> statement-breakpoint
ALTER TABLE "sheet_batches" ADD CONSTRAINT "sheet_batches_source_check" CHECK ("sheet_batches"."source" in ('surplus', 'closed'));