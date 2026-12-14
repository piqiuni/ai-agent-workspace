import assert from "node:assert/strict";
import test from "node:test";
import { inReviewPeriod, resolveReviewPeriod } from "../src/pm/reviews/period.js";

test("review periods use exclusive calendar ends across months", () => {
  const period = resolveReviewPeriod({ startDate: "2026-12-01", endDate: "2027-01-01", timeZone: "UTC" });
  assert.equal(period.startInstant, "2026-12-01T00:00:00.000Z");
  assert.equal(period.endInstant, "2027-01-01T00:00:00.000Z");
  assert.equal(inReviewPeriod(period, period.startAt), true);
  assert.equal(inReviewPeriod(period, period.endAt - 1), true);
  assert.equal(inReviewPeriod(period, period.endAt), false);
  assert.equal(inReviewPeriod(period, NaN), false);
});

test("review periods preserve 23 and 25 hour days during New York DST changes", () => {
  const spring = resolveReviewPeriod({ startDate: "2026-03-08", endDate: "2026-03-09",
    timeZone: "America/New_York" });
  assert.equal(spring.startInstant, "2026-03-08T05:00:00.000Z");
  assert.equal(spring.endInstant, "2026-03-09T04:00:00.000Z");
  assert.equal(spring.endAt - spring.startAt, 23 * 3_600_000);
  const autumn = resolveReviewPeriod({ startDate: "2026-11-01", endDate: "2026-11-02",
    timeZone: "America/New_York" });
  assert.equal(autumn.startInstant, "2026-11-01T04:00:00.000Z");
  assert.equal(autumn.endInstant, "2026-11-02T05:00:00.000Z");
  assert.equal(autumn.endAt - autumn.startAt, 25 * 3_600_000);
});

test("review periods support midnight transitions and reject skipped calendar dates", () => {
  const period = resolveReviewPeriod({ startDate: "2018-11-04", endDate: "2018-11-05",
    timeZone: "America/Sao_Paulo" });
  assert.equal(period.startInstant, "2018-11-04T03:00:00.000Z");
  assert.equal(period.endInstant, "2018-11-05T02:00:00.000Z");
  assert.throws(() => resolveReviewPeriod({ startDate: "2011-12-30", endDate: "2011-12-31",
    timeZone: "Pacific/Apia" }), /does not exist/);
});

test("review periods reject malformed, reversed, unbounded and unknown inputs", () => {
  const base = { startDate: "2026-12-01", endDate: "2027-01-01", timeZone: "UTC" };
  for (const patch of [
    { startDate: "2026-02-30" }, { startDate: "2026-1-01" },
    { startDate: "2027-01-01" }, { endDate: "2026-11-01" }, { endDate: "2028-01-01" },
    { timeZone: "+03:00" }, { timeZone: "Unknown/Place" }, { timeZone: "" },
  ]) assert.throws(() => resolveReviewPeriod({ ...base, ...patch }), {
    status: 400, code: "invalid_review_period",
  });
});
