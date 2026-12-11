const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const prisma = require("../src/lib/prisma");
const {
  getActiveGeofence,
  setActiveGeofence,
  hydrateSession,
} = require("../src/lib/geofence");
const { loadSessions, persistSession, forgetSession } = require("../src/lib/sessionStore");

/** Tunggu seluruh antrian penulisan selesai (persist bersifat fire-and-forget). */
function flush(ms = 40) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Session Store", () => {
  const originalSesi = prisma.sesiPresensi;
  let rows;
  let upserts;

  before(() => {
    rows = [];
    upserts = [];

    prisma.sesiPresensi = {
      findMany: async () => rows,
      upsert: async ({ where, create, update }) => {
        upserts.push({ where, create, update });
        const index = rows.findIndex((row) => row.kelasId === where.kelasId);
        const saved = { ...create, ...update, kelasId: where.kelasId };
        if (index >= 0) rows[index] = saved;
        else rows.push(saved);
        return saved;
      },
    };
  });

  after(() => {
    prisma.sesiPresensi = originalSesi;
  });

  beforeEach(() => {
    rows = [];
    upserts = [];
    for (const id of ["kelas-store-1", "kelas-store-2", "kelas-store-3", "kelas-store-5"]) {
      forgetSession(id);
    }
  });

  it("menyimpan sesi kelas ke database saat status berubah", async () => {
    setActiveGeofence({
      kelasId: "kelas-store-1",
      sessionOpen: false,
      closedAutomatically: true,
      closedAt: "2026-12-09T03:00:00.000Z",
      radius: 150,
      ruangan: "Lab 3",
    });
    await flush();

    assert.strictEqual(upserts.length, 1);
    assert.strictEqual(upserts[0].where.kelasId, "kelas-store-1");
    assert.strictEqual(upserts[0].create.isOpen, false);
    assert.strictEqual(upserts[0].create.closedAutomatically, true);
    assert.strictEqual(upserts[0].create.radius, 150);
    assert.strictEqual(upserts[0].create.ruangan, "Lab 3");
  });

  it("memetakan isOpen/isGeofenceActive ke sessionOpen/isActive", async () => {
    setActiveGeofence({ kelasId: "kelas-store-2", sessionOpen: false, isActive: false });
    await flush();

    assert.strictEqual(upserts[0].create.isOpen, false);
    assert.strictEqual(upserts[0].create.isGeofenceActive, false);
  });

  it("tidak menyimpan sesi global ke database", async () => {
    setActiveGeofence({ kelasId: "global", sessionOpen: false });
    await flush();

    assert.strictEqual(upserts.length, 0);
  });

  it("membuka sesi kembali mereset penanda penutupan", async () => {
    setActiveGeofence({ kelasId: "kelas-store-3", sessionOpen: false, closedAutomatically: true });
    await flush();
    upserts = [];

    setActiveGeofence({ kelasId: "kelas-store-3", sessionOpen: true });
    await flush();

    assert.strictEqual(upserts.length, 1);
    assert.strictEqual(upserts[0].update.isOpen, true);
    assert.strictEqual(upserts[0].update.closedAutomatically, false);
    assert.strictEqual(upserts[0].update.closedAt, null);
  });

  it("tidak menulis ulang bila hanya token QR yang berubah", async () => {
    setActiveGeofence({ kelasId: "kelas-store-5", sessionOpen: true, qrNonce: "NONCE-A" });
    await flush();
    assert.strictEqual(upserts.length, 1);

    setActiveGeofence({ kelasId: "kelas-store-5", qrNonce: "NONCE-B", qrTimestamp: Date.now() });
    await flush();

    assert.strictEqual(upserts.length, 1, "rotasi QR tidak boleh memicu tulis DB");
  });

  it("memulihkan sesi tersimpan ke cache saat server start", async () => {
    const closedAt = new Date("2026-12-09T03:00:00.000Z");
    rows = [
      {
        kelasId: "kelas-store-4",
        isOpen: false,
        isGeofenceActive: false,
        radius: 250,
        latitude: -6.89,
        longitude: 107.61,
        ruangan: "Ruang 9",
        pin: "99887",
        closedAutomatically: true,
        closedAt,
        closedBy: "dosen1",
      },
    ];

    const loaded = await loadSessions();
    const session = getActiveGeofence("kelas-store-4");

    assert.strictEqual(loaded, 1);
    assert.strictEqual(session.sessionOpen, false);
    assert.strictEqual(session.isActive, false);
    assert.strictEqual(session.radius, 250);
    assert.strictEqual(session.ruangan, "Ruang 9");
    assert.strictEqual(session.closedBy, "dosen1");
    assert.strictEqual(session.closedAt, closedAt.toISOString());
  });

  it("tidak menimpa cache dengan nilai null dari database", () => {
    setActiveGeofence({ kelasId: "kelas-store-5", pin: "24680" });
    hydrateSession("kelas-store-5", { sessionOpen: false, pin: null, ruangan: null });

    const session = getActiveGeofence("kelas-store-5");
    assert.strictEqual(session.sessionOpen, false);
    assert.strictEqual(session.pin, "24680", "pin cache harus dipertahankan");
    assert.strictEqual(session.ruangan, "Ruang 207", "ruangan default harus dipertahankan");
  });

  it("membiarkan default bila belum ada baris tersimpan", async () => {
    rows = [];
    const loaded = await loadSessions();

    assert.strictEqual(loaded, 0);
  });

  it("tidak melempar error saat penulisan database gagal", async () => {
    const original = prisma.sesiPresensi.upsert;
    prisma.sesiPresensi.upsert = async () => {
      throw new Error("relation violated");
    };

    try {
      await assert.doesNotReject(persistSession("kelas-tanpa-relasi", { sessionOpen: false }));
    } finally {
      prisma.sesiPresensi.upsert = original;
    }
  });
});
