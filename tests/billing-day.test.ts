import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBillingDay, nextBillingDay, rescheduleTime, ymdIn, skipDate } from "../src/lib/billing-day";

const iso = (d: Date) => d.toISOString();

test("Friday evening -> next Wednesday 9am New York (EST, UTC-5)", () => {
  assert.equal(iso(nextBillingDay(new Date("2026-11-13T23:00:00Z"))), "2026-11-18T14:00:00.000Z");
});

test("Wednesday before 9am -> same day", () => {
  assert.equal(iso(nextBillingDay(new Date("2026-11-18T12:30:00Z"))), "2026-11-18T14:00:00.000Z");
});

test("Wednesday after 9am -> following Wednesday, under 7 days away", () => {
  const now = new Date("2026-11-18T15:00:00Z");
  const d = nextBillingDay(now);
  assert.equal(iso(d), "2026-11-25T14:00:00.000Z");
  assert.ok(d.getTime() - now.getTime() < 7 * 86400000);
});

test("summer time (EDT, UTC-4)", () => {
  assert.equal(iso(nextBillingDay(new Date("2026-07-06T12:00:00Z"))), "2026-07-08T13:00:00.000Z");
});

test("label", () => {
  assert.equal(formatBillingDay(new Date("2026-11-18T14:00:00Z")), "Wednesday, Nov 18");
});

test("reschedule: coffee on any day at 9am New York", () => {
  const r = rescheduleTime("2026-12-15", false, new Date("2026-12-07T12:00:00Z"));
  assert.ok("at" in r);
  assert.equal(iso(r.at), "2026-12-15T14:00:00.000Z");
});

test("reschedule: cold brew only on Wednesdays", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  assert.ok("error" in rescheduleTime("2026-12-15", true, now));
  const r = rescheduleTime("2026-12-16", true, now);
  assert.ok("at" in r && iso(r.at) === "2026-12-16T14:00:00.000Z");
});

test("reschedule: rejects past, today after 8am, bad and far dates", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  assert.ok("error" in rescheduleTime("2026-12-06", false, now));
  assert.ok("error" in rescheduleTime("2026-12-07", false, new Date("2026-12-07T13:30:00Z")));
  assert.ok("error" in rescheduleTime("2026-02-30", false, now));
  assert.ok("error" in rescheduleTime("", false, now));
  assert.ok("error" in rescheduleTime("2028-01-05", false, now));
});

test("ymdIn uses store time", () => {
  assert.equal(ymdIn(new Date("2026-12-08T03:00:00Z")), "2026-12-07");
});

test("skipDate: 2-week cold brew stays on Wednesday", () => {
  assert.equal(skipDate(new Date("2026-12-23T14:00:00Z"), "2week", true).toISOString(), "2027-01-06T14:00:00.000Z");
});

test("skipDate: monthly cold brew lands on the Wednesday on/after a month later", () => {
  assert.equal(skipDate(new Date("2026-12-23T14:00:00Z"), "month", true).toISOString(), "2027-01-27T14:00:00.000Z");
});

test("skipDate: monthly beans keep the same time", () => {
  assert.equal(skipDate(new Date("2026-12-29T14:36:31Z"), "month", false).toISOString(), "2027-01-29T14:36:31.000Z");
});
