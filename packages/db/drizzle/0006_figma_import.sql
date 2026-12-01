CREATE TYPE "public"."asset_source" AS ENUM('upload', 'figma');--> statement-breakpoint
ALTER TYPE "public"."run_kind" ADD VALUE 'figma_import';--> statement-breakpoint
CREATE TABLE "figma_cache" (
	"project_id" uuid NOT NULL,
	"file_key" text NOT NULL,
	"version" text NOT NULL,
	"node_id" text DEFAULT '' NOT NULL,
	"kind" text NOT NULL,
	"body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "figma_cache_project_id_file_key_version_node_id_kind_pk" PRIMARY KEY("project_id","file_key","version","node_id","kind"),
	CONSTRAINT "figma_cache_kind_ck" CHECK (kind in ('nodes', 'styles', 'variables', 'image_fills', 'renders'))
);
--> statement-breakpoint
CREATE TABLE "figma_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"run_id" uuid,
	"page_spec_id" uuid,
	"file_key" text NOT NULL,
	"node_id" text NOT NULL,
	"version" text NOT NULL,
	"mapping" jsonb NOT NULL,
	"render_asset_id" uuid,
	"custom_run_id" uuid,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "figma_imports_page_spec_id_uq" UNIQUE("page_spec_id")
);
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "source" "asset_source" DEFAULT 'upload' NOT NULL;--> statement-breakpoint
ALTER TABLE "figma_cache" ADD CONSTRAINT "figma_cache_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "figma_imports" ADD CONSTRAINT "figma_imports_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "figma_imports" ADD CONSTRAINT "figma_imports_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "figma_imports" ADD CONSTRAINT "figma_imports_page_spec_id_page_specs_id_fk" FOREIGN KEY ("page_spec_id") REFERENCES "public"."page_specs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "figma_imports" ADD CONSTRAINT "figma_imports_render_asset_id_assets_id_fk" FOREIGN KEY ("render_asset_id") REFERENCES "public"."assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "figma_imports" ADD CONSTRAINT "figma_imports_custom_run_id_runs_id_fk" FOREIGN KEY ("custom_run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "figma_imports" ADD CONSTRAINT "figma_imports_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "figma_cache_created_at_idx" ON "figma_cache" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "figma_imports_project_id_created_at_idx" ON "figma_imports" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "assets_figma_project_id_hash_uq" ON "assets" USING btree ("project_id","hash") WHERE "assets"."source" = 'figma';