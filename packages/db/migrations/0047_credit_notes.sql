CREATE TABLE "credit_note" (
	"id" text PRIMARY KEY NOT NULL,
	"credit_note_number" text NOT NULL,
	"branch_id" text NOT NULL,
	"invoice_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"customer_name" text NOT NULL,
	"customer_email" text,
	"financial_year" text NOT NULL,
	"sequence_number" integer NOT NULL,
	"reason" text NOT NULL,
	"note" text NOT NULL,
	"tax_point_at" timestamp with time zone NOT NULL,
	"amount_paise" integer NOT NULL,
	"taxable_value_paise" integer NOT NULL,
	"cgst_paise" integer NOT NULL,
	"sgst_paise" integer NOT NULL,
	"gst_paise" integer NOT NULL,
	"tax_review_status" "tax_review_status" NOT NULL,
	"issuer_name" text NOT NULL,
	"issuer_legal_name" text,
	"issuer_gstin" text,
	"issuer_address" text,
	"issuer_state" text,
	"source" text NOT NULL,
	"refund_request_id" text NOT NULL,
	"requested_by" text NOT NULL,
	"approved_by" text NOT NULL,
	"approved_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_note_credit_note_number_unique" UNIQUE("credit_note_number"),
	CONSTRAINT "credit_note_number_check" CHECK (length(credit_note_number) <= 16 AND credit_note_number ~ '^[A-Z0-9]{1,4}/CN[0-9]{4}/[0-9]{4,}$'),
	CONSTRAINT "credit_note_financial_year_check" CHECK (financial_year ~ '^[0-9]{4}$'),
	CONSTRAINT "credit_note_sequence_number_check" CHECK (sequence_number > 0),
	CONSTRAINT "credit_note_reason_check" CHECK (reason IN ('deficient_service', 'excess_charged')),
	CONSTRAINT "credit_note_note_check" CHECK (note = btrim(note) AND length(note) BETWEEN 1 AND 500),
	CONSTRAINT "credit_note_amounts_check" CHECK (amount_paise > 0 AND taxable_value_paise >= 0 AND cgst_paise >= 0 AND sgst_paise >= 0
        AND gst_paise = cgst_paise + sgst_paise AND amount_paise = taxable_value_paise + gst_paise)
);
--> statement-breakpoint
CREATE TABLE "credit_note_item" (
	"credit_note_id" text NOT NULL,
	"line_number" integer NOT NULL,
	"invoice_item_id" text NOT NULL,
	"service_name_snapshot" text NOT NULL,
	"sac_code" text,
	"tax_version_id" text,
	"rate_bps" integer NOT NULL,
	"amount_paise" integer NOT NULL,
	"taxable_value_paise" integer NOT NULL,
	"cgst_paise" integer NOT NULL,
	"sgst_paise" integer NOT NULL,
	CONSTRAINT "credit_note_item_credit_note_id_line_number_pk" PRIMARY KEY("credit_note_id","line_number"),
	CONSTRAINT "credit_note_item_line_number_check" CHECK (line_number BETWEEN 1 AND 60),
	CONSTRAINT "credit_note_item_rate_check" CHECK (rate_bps BETWEEN 0 AND 2800),
	CONSTRAINT "credit_note_item_amounts_check" CHECK (amount_paise > 0 AND taxable_value_paise >= 0 AND cgst_paise >= 0 AND sgst_paise >= 0
        AND amount_paise = taxable_value_paise + cgst_paise + sgst_paise)
);
--> statement-breakpoint
CREATE TABLE "credit_note_sequence" (
	"branch_id" text NOT NULL,
	"financial_year" text NOT NULL,
	"last_number" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_note_sequence_branch_id_financial_year_pk" PRIMARY KEY("branch_id","financial_year"),
	CONSTRAINT "credit_note_sequence_financial_year_check" CHECK (financial_year ~ '^[0-9]{4}$'),
	CONSTRAINT "credit_note_sequence_last_number_check" CHECK (last_number > 0)
);
--> statement-breakpoint
ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_branch_id_branch_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branch"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_customer_id_user_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_invoice_branch_fk" FOREIGN KEY ("invoice_id","branch_id") REFERENCES "public"."invoice"("id","branch_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_note_item" ADD CONSTRAINT "credit_note_item_credit_note_id_credit_note_id_fk" FOREIGN KEY ("credit_note_id") REFERENCES "public"."credit_note"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_note_item" ADD CONSTRAINT "credit_note_item_invoice_item_id_invoice_item_id_fk" FOREIGN KEY ("invoice_item_id") REFERENCES "public"."invoice_item"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_note_item" ADD CONSTRAINT "credit_note_item_tax_version_id_branch_tax_version_id_fk" FOREIGN KEY ("tax_version_id") REFERENCES "public"."branch_tax_version"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_note_sequence" ADD CONSTRAINT "credit_note_sequence_branch_id_branch_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branch"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_note_request_uidx" ON "credit_note" USING btree ("source","refund_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_note_sequence_uidx" ON "credit_note" USING btree ("branch_id","financial_year","sequence_number");--> statement-breakpoint
CREATE INDEX "credit_note_invoice_idx" ON "credit_note" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "credit_note_customer_idx" ON "credit_note" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "credit_note_branch_tax_point_idx" ON "credit_note" USING btree ("branch_id","tax_point_at");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_note_item_line_uidx" ON "credit_note_item" USING btree ("credit_note_id","invoice_item_id");--> statement-breakpoint
CREATE INDEX "credit_note_item_invoice_item_idx" ON "credit_note_item" USING btree ("invoice_item_id");