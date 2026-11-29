CREATE TYPE "public"."dev_slot_status" AS ENUM('pending', 'dev', 'built');--> statement-breakpoint
ALTER TABLE "project_state" ADD COLUMN "dev_slot" "dev_slot_status";--> statement-breakpoint
ALTER TABLE "project_state" ADD COLUMN "dev_slot_at" timestamp with time zone;