CREATE TYPE "public"."asset_status" AS ENUM('pending', 'ready', 'failed');--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "status" "asset_status" DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "processed_hash" text;--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "processed_mime" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "input" jsonb;