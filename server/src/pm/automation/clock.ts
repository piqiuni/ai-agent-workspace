import { computeNextRunAt } from "../../schedules/cron.js";
import { resolveReviewPeriod, type ReviewPeriodInput } from "../reviews/period.js";
import type { AutomationRule } from "./types.js";

export function nextOccurrence(rule: AutomationRule, now: number): number | null {
  if (!rule.enabled || rule.trigger.kind !== "weekly") return null;
  return computeNextRunAt("cron", `0 ${rule.trigger.hour} * * ${rule.trigger.weekday}`, now, rule.timeZone);
}

export function previousWeek(at: number, timeZone: string): ReviewPeriodInput {
  const formatter = new Intl.DateTimeFormat("en-US", { timeZone, calendar: "iso8601",
    numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit" });
  const parts = formatter.formatToParts(at);
  const endDate = ["year", "month", "day"].map(key => parts.find(part => part.type === key)!.value).join("-");
  const nominal = new Date(`${endDate}T12:00:00Z`);
  nominal.setUTCDate(nominal.getUTCDate() - 7);
  const input = { startDate: nominal.toISOString().slice(0, 10), endDate, timeZone };
  resolveReviewPeriod(input);
  return input;
}
