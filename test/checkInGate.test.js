const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");
const prisma = require("../src/lib/prisma");
const { getCheckInBlockReason } = require("../src/lib/sessionWindow");

/** Bangun Date dari jam WIB tertentu pada 9 Desember 2026 (Rabu). */
function wibDay(hour, minute = 0) {
  return new Date(Date.UTC(2026, 11, 9, hour - 7, minute));
}

describe("Check-in time gate", () => {
  const originalFindMany = prisma.jadwalKelas.findMany;

  before(() => {
    prisma.jadwalKelas.findMany = async () => [
      { hari: "RABU", jamMulai: "08:00", jamSelesai: "10:00" },
    ];
  });

  after(() => {
    prisma.jadwalKelas.findMany = originalFindMany;
  });

  it("allows check-in during class hours", async () => {
    assert.strictEqual(await getCheckInBlockReason("kelas-1", wibDay(9)), null);
  });

  it("rejects check-in after jam selesai with the end time in the message", async () => {
    const reason = await getCheckInBlockReason("kelas-1", wibDay(10, 30));
    assert.match(reason, /sudah berakhir/);
    assert.match(reason, /10:00/);
  });

  it("rejects check-in long before jam mulai", async () => {
    const reason = await getCheckInBlockReason("kelas-1", wibDay(5));
    assert.match(reason, /belum dibuka/);
    assert.match(reason, /08:00/);
  });

  it("does not gate classes without a kelasId", async () => {
    assert.strictEqual(await getCheckInBlockReason(null, wibDay(23)), null);
    assert.strictEqual(await getCheckInBlockReason("global", wibDay(23)), null);
  });

  it("does not gate when the class has no schedule today", async () => {
    prisma.jadwalKelas.findMany = async () => [];
    try {
      assert.strictEqual(await getCheckInBlockReason("kelas-1", wibDay(23)), null);
    } finally {
      prisma.jadwalKelas.findMany = async () => [
        { hari: "RABU", jamMulai: "08:00", jamSelesai: "10:00" },
      ];
    }
  });
});
