// Run with Node 24: node --test scripts/availability.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { isRangeUnavailable, propertyDate, readStay } from "../src/assets/js/stay-availability.js";
import { propertyDate as serverDate } from "../worker/src/lib/property-date.ts";

test("the website and the API change dates at Gudauri midnight", () => {
  for (const date of [propertyDate, serverDate]) {
    assert.equal(date(Date.parse("2026-12-23T19:59:59Z")), "2026-12-23");
    assert.equal(date(Date.parse("2026-12-23T20:00:00Z")), "2026-12-24");
    assert.equal(date(Date.parse("2026-12-31T20:00:00Z")), "2027-01-01");
  }
});

test("a same-day search expires at midnight even if the feed omits that night", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T19:59:59Z") });
  const stay = new URLSearchParams("checkin=2026-12-23&checkout=2026-12-24");
  assert.ok(readStay(stay));
  t.mock.timers.tick(1000);
  assert.equal(readStay(stay), null);
  assert.ok(readStay(new URLSearchParams("checkin=2026-12-24&checkout=2026-12-25")));
});

test("the next guest's first night remains a valid checkout date", () => {
  const dates = { "2026-12-29": "blocked" };
  assert.equal(isRangeUnavailable("2026-12-24", "2026-12-29", dates), false);
  assert.equal(isRangeUnavailable("2026-12-24", "2026-12-30", dates), true);
});
