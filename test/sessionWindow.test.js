const { describe, it } = require("node:test");
const assert = require("node:assert");
const {
  evaluateSessionWindow,
  getWibContext,
  formatMinutes,
  timeToMinutes,
  GRACE_BEFORE_START_MINUTES,
} = require("../src/lib/sessionWindow");

/** Bangun Date dari jam WIB tertentu pada 9 Desember 2026 (Rabu). */
function wibDay(hour, minute = 0) {
  // WIB = UTC+7, jadi kurangi 7 jam untuk mendapatkan instan UTC-nya.
  return new Date(Date.UTC(2026, 11, 9, hour - 7, minute));
}

const RABU_SCHEDULE = [{ hari: "RABU", jamMulai: "08:00", jamSelesai: "10:00", ruangan: "Lab 1" }];

describe("Session Window", () => {
  it("parses HH:mm into minutes", () => {
    assert.strictEqual(timeToMinutes("08:00"), 480);
    assert.strictEqual(timeToMinutes("8.30"), 510);
    assert.strictEqual(timeToMinutes("23:59"), 1439);
  });

  it("returns null for invalid time", () => {
    assert.strictEqual(timeToMinutes("abc"), null);
    assert.strictEqual(timeToMinutes(""), null);
    assert.strictEqual(timeToMinutes(null), null);
  });

  it("formats minutes back into HH:mm", () => {
    assert.strictEqual(formatMinutes(480), "08:00");
    assert.strictEqual(formatMinutes(615), "10:15");
    assert.strictEqual(formatMinutes(null), "-");
  });

  it("resolves WIB day and minute regardless of server timezone", () => {
    // 02:30 UTC tanggal 9 Desember = 09:30 WIB tanggal 9 Desember (Rabu)
    const ctx = getWibContext(new Date(Date.UTC(2026, 11, 9, 2, 30)));
    assert.strictEqual(ctx.hari, "RABU");
    assert.strictEqual(ctx.minutes, 570);
    assert.strictEqual(ctx.dateKey, "2026-12-09");
  });

  it("reports NO_SCHEDULE when the class has no schedule today", () => {
    const window = evaluateSessionWindow(
      [{ hari: "SENIN", jamMulai: "08:00", jamSelesai: "10:00" }],
      wibDay(9)
    );
    assert.strictEqual(window.status, "NO_SCHEDULE");
  });

  it("reports BEFORE when checked in earlier than the grace period", () => {
    const window = evaluateSessionWindow(RABU_SCHEDULE, wibDay(7, 40));
    assert.strictEqual(window.status, "BEFORE");
    assert.strictEqual(window.startMinutes, 480);
  });

  it("reports OPEN inside the grace period before class starts", () => {
    const grace = GRACE_BEFORE_START_MINUTES;
    const window = evaluateSessionWindow(RABU_SCHEDULE, wibDay(8, 0 - grace + 1));
    assert.strictEqual(window.status, "OPEN");
  });

  it("reports OPEN during class hours", () => {
    assert.strictEqual(evaluateSessionWindow(RABU_SCHEDULE, wibDay(9)).status, "OPEN");
    assert.strictEqual(evaluateSessionWindow(RABU_SCHEDULE, wibDay(10, 0)).status, "OPEN");
  });

  it("reports CLOSED once jam selesai has passed", () => {
    const window = evaluateSessionWindow(RABU_SCHEDULE, wibDay(10, 1));
    assert.strictEqual(window.status, "CLOSED");
    assert.strictEqual(window.endMinutes, 600);
  });

  it("recognises a long-past schedule as CLOSED", () => {
    assert.strictEqual(evaluateSessionWindow(RABU_SCHEDULE, wibDay(23, 0)).status, "CLOSED");
  });

  it("merges multiple schedules of the same day into one window", () => {
    const window = evaluateSessionWindow(
      [
        { hari: "RABU", jamMulai: "13:00", jamSelesai: "15:00" },
        { hari: "RABU", jamMulai: "08:00", jamSelesai: "10:00" },
      ],
      wibDay(12)
    );
    assert.strictEqual(window.startMinutes, 480);
    assert.strictEqual(window.endMinutes, 900);
    assert.strictEqual(window.status, "OPEN");
  });

  it("ignores schedules whose times are malformed", () => {
    const window = evaluateSessionWindow(
      [{ hari: "RABU", jamMulai: "", jamSelesai: "10:00" }],
      wibDay(9)
    );
    assert.strictEqual(window.status, "NO_SCHEDULE");
  });
});
