const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");
const express = require("express");
const jwt = require("jsonwebtoken");
const prisma = require("../src/lib/prisma");
const attendanceRouter = require("../src/routes/attendance.routes");
const mahasiswaRouter = require("../src/routes/mahasiswa.routes");

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/attendance", attendanceRouter);
  app.use("/api/mahasiswa", mahasiswaRouter);
  return app;
}

describe("Attendance & KRS Route Unit Tests", () => {
  let server;
  let baseUrl;
  const jwtSecret = process.env.JWT_SECRET || "test_secret_attendance_routes";
  const origEnvSecret = process.env.JWT_SECRET;

  const originals = {
    kelasFindUnique: prisma.kelas.findUnique,
    attendanceFindFirst: prisma.attendance.findFirst,
    attendanceCreate: prisma.attendance.create,
    kelasMahasiswaFindMany: prisma.kelasMahasiswa.findMany,
    notificationCreate: prisma.notification.create,
  };

  before(async () => {
    process.env.JWT_SECRET = jwtSecret;
    const app = buildTestApp();
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    prisma.kelas.findUnique = originals.kelasFindUnique;
    prisma.attendance.findFirst = originals.attendanceFindFirst;
    prisma.attendance.create = originals.attendanceCreate;
    prisma.kelasMahasiswa.findMany = originals.kelasMahasiswaFindMany;
    prisma.notification.create = originals.notificationCreate;
    process.env.JWT_SECRET = origEnvSecret;

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("rejects unauthenticated POST /api/attendance/session/geofence with 401", async () => {
    const res = await fetch(`${baseUrl}/api/attendance/session/geofence`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: false }),
    });
    assert.strictEqual(res.status, 401);
  });

  it("rejects MAHASISWA role on POST /api/attendance/session/geofence with 403", async () => {
    const mhsToken = jwt.sign({ id: "mhs-1", nim: "123", role: "MAHASISWA" }, jwtSecret);
    const res = await fetch(`${baseUrl}/api/attendance/session/geofence`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mhsToken}`,
      },
      body: JSON.stringify({ isActive: false }),
    });
    assert.strictEqual(res.status, 403);
  });

  it("allows DOSEN role on POST /api/attendance/session/geofence", async () => {
    const dosenToken = jwt.sign({ id: "dsn-1", email: "dosen@sama.ac.id", role: "DOSEN" }, jwtSecret);
    const res = await fetch(`${baseUrl}/api/attendance/session/geofence`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${dosenToken}`,
      },
      body: JSON.stringify({ isActive: true, radius: 120, ruangan: "Lab 1" }),
    });
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.data.radius, 120);
  });

  it("blocks MAHASISWA from submitting PRESENT via POST /api/attendance", async () => {
    const mhsToken = jwt.sign({ id: "mhs-1", nim: "123", role: "MAHASISWA" }, jwtSecret);
    const res = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mhsToken}`,
      },
      body: JSON.stringify({
        mahasiswaId: "mhs-1",
        date: "2026-12-08",
        status: "PRESENT",
      }),
    });
    assert.strictEqual(res.status, 403);
  });

  it("creates SAKIT attendance with kelasId via POST /api/attendance without mahasiswaId_date", async () => {
    const mhsToken = jwt.sign({ id: "mhs-1", nim: "123", role: "MAHASISWA" }, jwtSecret);
    let capturedCreateData = null;

    prisma.kelas.findUnique = async ({ where }) =>
      where.id === "kelas-1" ? { id: "kelas-1" } : null;
    prisma.attendance.findFirst = async () => null;
    prisma.attendance.create = async ({ data }) => {
      capturedCreateData = data;
      return {
        id: "att-1",
        ...data,
        mahasiswa: { nim: "123", name: "Budi", jurusan: "TI", semester: 3 },
        kelas: { id: "kelas-1", kode: "IF101", nama: "Algoritma" },
      };
    };
    prisma.notification.create = async () => ({ id: "notif-1" });

    const res = await fetch(`${baseUrl}/api/attendance`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mhsToken}`,
      },
      body: JSON.stringify({
        mahasiswaId: "mhs-1",
        kelasId: "kelas-1",
        date: "2026-12-08",
        status: "SAKIT",
        notes: "Demam tinggi",
      }),
    });
    const body = await res.json();

    assert.strictEqual(res.status, 201);
    assert.strictEqual(body.success, true);
    assert.strictEqual(capturedCreateData.kelasId, "kelas-1");
    assert.strictEqual(capturedCreateData.status, "SAKIT");
  });

  it("returns enrolled classes for GET /api/mahasiswa/me/krs", async () => {
    const mhsToken = jwt.sign({ id: "mhs-1", nim: "123", role: "MAHASISWA" }, jwtSecret);

    prisma.kelasMahasiswa.findMany = async () => [
      {
        enrolledAt: new Date("2026-09-01T00:00:00.000Z"),
        kelas: {
          id: "kelas-1",
          kode: "IF101",
          nama: "Algoritma",
          deskripsi: "Dasar pemrograman",
          dosen: { id: "dsn-1", username: "budi_santoso", email: "budi@sama.ac.id" },
          jadwals: [{ id: "j-1", hari: "SENIN", jamMulai: "08:00", jamSelesai: "10:00", ruangan: "Lab 1" }],
          _count: { mahasiswas: 25 },
        },
      },
    ];

    const res = await fetch(`${baseUrl}/api/mahasiswa/me/krs`, {
      headers: { Authorization: `Bearer ${mhsToken}` },
    });
    const body = await res.json();

    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.data.length, 1);
    assert.strictEqual(body.data[0].kodeKelas, "IF101");
    assert.strictEqual(body.data[0].status, "AKTIF");
  });
});
