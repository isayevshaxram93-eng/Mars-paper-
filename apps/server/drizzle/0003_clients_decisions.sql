DROP INDEX "clients_name_norm_key";--> statement-breakpoint
CREATE INDEX "clients_name_norm_idx" ON "clients" USING btree ("name_norm");--> statement-breakpoint
ALTER TABLE "clients" DROP COLUMN "active_since";