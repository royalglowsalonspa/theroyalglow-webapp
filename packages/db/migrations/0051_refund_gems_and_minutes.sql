ALTER TYPE "public"."loyalty_tx_type" ADD VALUE 'reversed';--> statement-breakpoint
CREATE TABLE "membership_surrender" (
	"credit_note_id" text PRIMARY KEY NOT NULL,
	"spa_membership_id" text NOT NULL,
	"minutes" integer NOT NULL,
	"amount_paise" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_surrender_minutes_check" CHECK (minutes > 0 AND amount_paise > 0)
);
--> statement-breakpoint
ALTER TABLE "loyalty_transaction" DROP CONSTRAINT "loyalty_transaction_amount_check";--> statement-breakpoint
ALTER TABLE "loyalty_transaction" DROP CONSTRAINT "loyalty_transaction_batch_check";--> statement-breakpoint
ALTER TABLE "spa_membership" DROP CONSTRAINT "spa_membership_reserved_check";--> statement-breakpoint
ALTER TABLE "loyalty_transaction" ADD COLUMN "credit_note_id" text;--> statement-breakpoint
ALTER TABLE "spa_membership" ADD COLUMN "surrendered_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "membership_surrender" ADD CONSTRAINT "membership_surrender_credit_note_id_credit_note_id_fk" FOREIGN KEY ("credit_note_id") REFERENCES "public"."credit_note"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "membership_surrender" ADD CONSTRAINT "membership_surrender_spa_membership_id_spa_membership_id_fk" FOREIGN KEY ("spa_membership_id") REFERENCES "public"."spa_membership"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "membership_surrender_membership_idx" ON "membership_surrender" USING btree ("spa_membership_id");--> statement-breakpoint
ALTER TABLE "loyalty_transaction" ADD CONSTRAINT "loyalty_transaction_credit_note_id_credit_note_id_fk" FOREIGN KEY ("credit_note_id") REFERENCES "public"."credit_note"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "loyalty_transaction_credit_note_idx" ON "loyalty_transaction" USING btree ("credit_note_id","batch_id") WHERE credit_note_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "loyalty_transaction" ADD CONSTRAINT "loyalty_transaction_reversed_check" CHECK (("loyalty_transaction"."type"::text = 'reversed') = ("loyalty_transaction"."credit_note_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "loyalty_transaction" ADD CONSTRAINT "loyalty_transaction_amount_check" CHECK (CASE WHEN "loyalty_transaction"."type"::text IN ('expired', 'reversed') THEN "loyalty_transaction"."gems_amount" < 0 WHEN "loyalty_transaction"."type"::text = 'adjusted' THEN "loyalty_transaction"."gems_amount" <> 0 ELSE "loyalty_transaction"."gems_amount" > 0 END);--> statement-breakpoint
ALTER TABLE "loyalty_transaction" ADD CONSTRAINT "loyalty_transaction_batch_check" CHECK (("loyalty_transaction"."type"::text IN ('expired', 'reversed')) = ("loyalty_transaction"."batch_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "spa_membership" ADD CONSTRAINT "spa_membership_reserved_check" CHECK ("spa_membership"."reserved_minutes" >= 0 AND "spa_membership"."surrendered_minutes" >= 0 AND "spa_membership"."used_hours_minutes" + "spa_membership"."reserved_minutes" + "spa_membership"."surrendered_minutes" <= "spa_membership"."total_hours_minutes");