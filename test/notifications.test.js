const { describe, it } = require("node:test");
const assert = require("node:assert");
const { getJakartaDateParts } = require("../src/services/notification.service");

describe("Notification Service Unit Tests", () => {
  it("should derive WIB date string, hari enum, and startOfDayWIB", () => {
    // Arrange: 2026-11-28T17:30:00Z is 2026-11-29 00:30 WIB (Minggu)
    const utcDate = new Date("2026-11-28T17:30:00.000Z");

    // Act
    const parts = getJakartaDateParts(utcDate);

    // Assert
    assert.strictEqual(parts.dateStr, "2026-11-29");
    assert.strictEqual(parts.hari, "MINGGU");
    assert.strictEqual(parts.startOfDayWIB.toISOString(), "2026-11-28T17:00:00.000Z");
  });
});
