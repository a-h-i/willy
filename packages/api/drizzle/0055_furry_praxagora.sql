CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TABLE "company_keywords" (
	"company_id" uuid NOT NULL,
	"text" text NOT NULL,
	"origin" text NOT NULL,
	"weight" real NOT NULL,
	CONSTRAINT "company_keywords_company_id_origin_text_pk" PRIMARY KEY("company_id","origin","text")
);
--> statement-breakpoint
CREATE TABLE "text_embeddings" (
	"model" text NOT NULL,
	"text" text NOT NULL,
	"embedding" vector(256),
	"failed_at" timestamp (3) with time zone,
	"failed_by_job" boolean DEFAULT false NOT NULL,
	CONSTRAINT "text_embeddings_model_text_pk" PRIMARY KEY("model","text")
);
--> statement-breakpoint
ALTER TABLE "company_keywords" ADD CONSTRAINT "company_keywords_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "company_keywords_text_idx" ON "company_keywords" USING btree ("text");--> statement-breakpoint
CREATE INDEX "text_embeddings_failed_by_job_idx" ON "text_embeddings" USING btree ("failed_at") WHERE "text_embeddings"."failed_by_job";--> statement-breakpoint
CREATE INDEX "jobs_embed_failed_idx" ON "jobs" USING btree ("updated_at") WHERE "jobs"."type" = 'embed_texts' AND "jobs"."status" = 'failed';