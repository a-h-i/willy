CREATE TABLE "pipeline_crons" (
	"pipeline_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"every_minutes" integer NOT NULL,
	"next_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "pipeline_crons_pipeline_id_node_id_pk" PRIMARY KEY("pipeline_id","node_id")
);
--> statement-breakpoint
CREATE TABLE "pipeline_subscriptions" (
	"pipeline_id" uuid NOT NULL,
	"node_id" text NOT NULL,
	"from_pipeline_id" uuid NOT NULL,
	"from_node_id" text NOT NULL,
	CONSTRAINT "pipeline_subscriptions_pk" PRIMARY KEY("pipeline_id","node_id","from_pipeline_id","from_node_id")
);
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "entity_type" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "entity_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "pipeline_crons" ADD CONSTRAINT "pipeline_crons_pipeline_id_pipelines_id_fk" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipelines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_subscriptions" ADD CONSTRAINT "pipeline_subscriptions_pipeline_id_pipelines_id_fk" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipelines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_subscriptions" ADD CONSTRAINT "pipeline_subscriptions_from_pipeline_id_pipelines_id_fk" FOREIGN KEY ("from_pipeline_id") REFERENCES "public"."pipelines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pipeline_crons_next_at_idx" ON "pipeline_crons" USING btree ("next_at");--> statement-breakpoint
CREATE INDEX "pipeline_subscriptions_from_idx" ON "pipeline_subscriptions" USING btree ("from_pipeline_id","from_node_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_active_source_idx" ON "runs" USING btree ("pipeline_id") WHERE "runs"."state" = 'running' AND "runs"."entity_id" IS NULL;