import { reportSystemEvent, type SystemEvent } from "@gateway/db";
import type { SQL } from "bun";

export function report(db: SQL, event: Omit<SystemEvent, "service">): void {
  reportSystemEvent(db, { ...event, service: "billing" });
}
