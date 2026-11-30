CREATE TYPE "public"."report_kind" AS ENUM('daily_brief', 'weekly_report');--> statement-breakpoint
CREATE TABLE "reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"outlet_id" uuid NOT NULL,
	"kind" "report_kind" NOT NULL,
	"business_date" date NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"body_markdown" text NOT NULL,
	"body_text" text NOT NULL,
	"structured_data" jsonb NOT NULL,
	"verified_at" timestamp with time zone,
	"rag_ingested_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reports_run_id_kind_unique" UNIQUE("run_id","kind")
);
--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_outlet_id_outlets_id_fk" FOREIGN KEY ("outlet_id") REFERENCES "public"."outlets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reports_outlet_kind_date_idx" ON "reports" USING btree ("outlet_id","kind","business_date");