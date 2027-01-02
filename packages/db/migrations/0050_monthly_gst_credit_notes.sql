ALTER TABLE "monthly_gst_summary" ADD COLUMN "credit_note_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_gst_summary" ADD COLUMN "credited_taxable_value_paise" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "monthly_gst_summary" ADD COLUMN "credited_gst_amount_paise" integer DEFAULT 0 NOT NULL;