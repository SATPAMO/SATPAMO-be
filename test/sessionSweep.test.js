const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert");
const { getActiveGeofence, setActiveGeofence, validateLocation } = require("../src/lib/geofence");
const { syncSessionState } = require("../src/lib/sessionSweep");

/** Bangun Date dari jam WIB tertentu pada 9 Desember 2026 (Rabu). */
function wibDay(hour, minute = 0) {
  return new Date(Date.UTC(2026, 11, 9, hour - 7, minute));
}

const KELAS = {
  id: "kelas-auto-end",
  nama: "Pemrograman Mobile",
  jadwals: [{ hari: "RABU", jamMulai: "08:00", jamSelesai: "10:00" }],
};

describe("Auto-end sesi presensi", () => {
  beforeEach(() => {
    setActiveGeofence({
      kelasId: KELAS.id,
      isActive: true,
      sessionOpen: true,
      closedAutomatically: false,
      closedAt: null,
    });
  });

  it("keeps the session open while the schedule is still running", () => {
    const result = syncSessionState(KELAS, wibDay(9));

    assert.strictEqual(result.closed, false);
    assert.strictEqual(getActiveGeofence(KELAS.id).sessionOpen, true);
  });

  it("closes the session once jam selesai has passed", () => {
    const result = syncSessionState(KELAS, wibDay(10, 30));
    const session = getActiveGeofence(KELAS.id);

    assert.strictEqual(result.closed, true);
    assert.strictEqual(result.jamSelesai, "10:00");
    assert.strictEqual(session.sessionOpen, false);
    assert.strictEqual(session.closedAutomatically, true);
    assert.ok(session.closedAt);
  });

  it("is idempotent: a second sweep does not re-close", () => {
    syncSessionState(KELAS, wibDay(11));
    const result = syncSessionState(KELAS, wibDay(11, 5));

    assert.strictEqual(result.closed, false);
  });

  it("reopens an auto-closed session only on the next scheduled day", () => {
    // Rabu 9 Desember: sesi ditutup otomatis setelah jam selesai.
    syncSessionState(KELAS, wibDay(11));
    assert.strictEqual(getActiveGeofence(KELAS.id).sessionOpen, false);

    // Masih Rabu, sesi tetap tertutup walau jam kuliah dibayangkan mundur.
    const sameDay = syncSessionState(KELAS, wibDay(9));
    assert.strictEqual(sameDay.reopened, false);
    assert.strictEqual(getActiveGeofence(KELAS.id).sessionOpen, false);

    // Rabu berikutnya (16 Desember) sesi dibuka lagi untuk jadwal baru.
    const nextWeek = wibDay(9);
    nextWeek.setUTCDate(nextWeek.getUTCDate() + 7);
    const result = syncSessionState(KELAS, nextWeek);

    assert.strictEqual(result.reopened, true);
    assert.strictEqual(getActiveGeofence(KELAS.id).sessionOpen, true);
  });

  it("never reopens a session the dosen closed manually on the same day", () => {
    // Penutupan manual dicap pada hari yang sama (Rabu 9 Desember WIB).
    setActiveGeofence({
      kelasId: KELAS.id,
      sessionOpen: false,
      closedAt: wibDay(8).toISOString(),
    });

    const result = syncSessionState(KELAS, wibDay(9));
    assert.strictEqual(result.reopened, false);
    assert.strictEqual(getActiveGeofence(KELAS.id).sessionOpen, false);
  });

  it("marks a manual close as automatic when the schedule already ended", () => {
    setActiveGeofence({ kelasId: KELAS.id, sessionOpen: false, closedAt: wibDay(7).toISOString() });

    syncSessionState(KELAS, wibDay(11));

    assert.strictEqual(getActiveGeofence(KELAS.id).closedAutomatically, true);
  });

  it("leaves the session untouched when the class has no schedule today", () => {
    const kelas = { ...KELAS, jadwals: [{ hari: "SENIN", jamMulai: "08:00", jamSelesai: "10:00" }] };

    const result = syncSessionState(kelas, wibDay(23));
    assert.strictEqual(result.closed, false);
    assert.strictEqual(getActiveGeofence(KELAS.id).sessionOpen, true);
  });

  it("blocks check-in after the session is auto-closed", () => {
    syncSessionState(KELAS, wibDay(11));

    const geo = validateLocation(-6.89042, 107.61031, KELAS.id);
    assert.strictEqual(geo.isSessionActive, false);
    assert.strictEqual(geo.isValid, false);
    assert.match(geo.reason, /sudah ditutup/);
  });

  it("still allows check-in while the session is open", () => {
    const geo = validateLocation(-6.89042, 107.61031, KELAS.id);
    assert.strictEqual(geo.isSessionActive, true);
    assert.strictEqual(geo.isValid, true);
  });

  it("keeps the radius geofence independent from the session state", () => {
    // Radar dimatikan (Bebas Lokasi) tapi sesi tetap terbuka.
    setActiveGeofence({ kelasId: KELAS.id, isActive: false, sessionOpen: true });

    const geo = validateLocation(0, 0, KELAS.id);
    assert.strictEqual(geo.isSessionActive, true);
    assert.strictEqual(geo.isGeofenceActive, false);
    assert.strictEqual(geo.isValid, true);
  });

  it("does not close other classes when one class auto-ends", () => {
    const OTHER = {
      id: "kelas-other",
      nama: "Basis Data",
      jadwals: [{ hari: "RABU", jamMulai: "13:00", jamSelesai: "15:00" }],
    };
    setActiveGeofence({ kelasId: OTHER.id, isActive: true, sessionOpen: true });

    syncSessionState(KELAS, wibDay(11));

    assert.strictEqual(getActiveGeofence(KELAS.id).sessionOpen, false);
    assert.strictEqual(getActiveGeofence(OTHER.id).sessionOpen, true);
  });
});
