const { describe, it } = require("node:test");
const assert = require("node:assert");
const {
  DEFAULT_RETENTION_HOURS,
  getRetentionHours,
  getRetentionCutoff,
} = require("../src/lib/photoRetention");

describe("Photo Retention", () => {
  it("defaults to 24 hours", () => {
    assert.strictEqual(DEFAULT_RETENTION_HOURS, 24);
  });

  it("computes cutoff 24 hours before now", () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const cutoff = getRetentionCutoff(now);

    assert.strictEqual(cutoff.toISOString(), "2026-12-06T12:00:00.000Z");
  });

  it("ignores invalid env override", () => {
    const previous = process.env.PHOTO_RETENTION_HOURS;
    process.env.PHOTO_RETENTION_HOURS = "abc";
    assert.strictEqual(getRetentionHours(), DEFAULT_RETENTION_HOURS);
    process.env.PHOTO_RETENTION_HOURS = previous;
  });
});
