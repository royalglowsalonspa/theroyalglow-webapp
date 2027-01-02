CREATE TABLE "branch_accountant" (
	"branch_id" text NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"added_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "branch_accountant_branch_id_email_pk" PRIMARY KEY("branch_id","email"),
	CONSTRAINT "branch_accountant_email_check" CHECK (email = lower(btrim(email)) AND length(email) <= 254
        AND email ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'),
	CONSTRAINT "branch_accountant_name_check" CHECK (name IS NULL OR (name = btrim(name) AND length(name) BETWEEN 1 AND 120))
);
--> statement-breakpoint
CREATE TABLE "invoice_portal_branch" (
	"branch_id" text PRIMARY KEY NOT NULL,
	"automatic_email_from" timestamp with time zone,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "branch_accountant" ADD CONSTRAINT "branch_accountant_branch_id_branch_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branch"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branch_accountant" ADD CONSTRAINT "branch_accountant_added_by_user_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_portal_branch" ADD CONSTRAINT "invoice_portal_branch_branch_id_branch_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branch"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_portal_branch" ADD CONSTRAINT "invoice_portal_branch_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "branch_accountant_email_idx" ON "branch_accountant" USING btree ("email");