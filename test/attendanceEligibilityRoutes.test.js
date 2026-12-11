process.env.JWT_SECRET = "test_attendance_eligibility_secret";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const express = require("express");
const jwt = require("jsonwebtoken");
const prisma = require("../src/lib/prisma");
const geofence = require("../src/lib/geofence");
const geminiService = require("../src/services/gemini.service");
const notificationService = require("../src/services/notification.service");

geminiService.verifySelfieWithGemini = async () => ({
  verdict: "VERIFIED",
  isRealPerson: true,
  isFaceClear: true,
  spoofDetected: false,
  confidence: 100,
  reason: "test",
});
notificationService.createStudentNotification = async () => null;

const attendanceRouter = require("../src/routes/attendance.routes");

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/attendance", attendanceRouter);
  return app;
}

const originals = {
  mahasiswaFindUnique: prisma.mahasiswa.findUnique,
  kelasFindUnique: prisma.kelas.findUnique,
  enrollmentFindUnique: prisma.kelasMahasiswa.findUnique,
  attendanceFindFirst: prisma.attendance.findFirst,
  attendanceFindMany: prisma.attendance.findMany,
  attendanceAggregate: prisma.attendance.aggregate,
  attendanceCreate: prisma.attendance.create,
  attendanceUpdate: prisma.attendance.update,
  jadwalFindMany: prisma.jadwalKelas.findMany,
  jadwalFindFirst: prisma.jadwalKelas.findFirst,
  notificationCreate: prisma.notification.create,
  verifySelfieWithGemini: geminiService.verifySelfieWithGemini,
  createStudentNotification: notificationService.createStudentNotification,
};

let server;
let baseUrl;

before(async () => {
  const app = buildTestApp();
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  prisma.mahasiswa.findUnique = originals.mahasiswaFindUnique;
  prisma.kelas.findUnique = originals.kelasFindUnique;
  prisma.kelasMahasiswa.findUnique = originals.enrollmentFindUnique;
  prisma.attendance.findFirst = originals.attendanceFindFirst;
  prisma.attendance.findMany = originals.attendanceFindMany;
  prisma.attendance.aggregate = originals.attendanceAggregate;
  prisma.attendance.create = originals.attendanceCreate;
  prisma.attendance.update = originals.attendanceUpdate;
  prisma.jadwalKelas.findMany = originals.jadwalFindMany;
  prisma.jadwalKelas.findFirst = originals.jadwalFindFirst;
  prisma.notification.create = originals.notificationCreate;
  geminiService.verifySelfieWithGemini = originals.verifySelfieWithGemini;
  notificationService.createStudentNotification = originals.createStudentNotification;
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  prisma.mahasiswa.findUnique = async () => ({
    id: "mhs-no-class",
    nim: "202401009",
    name: "Mahasiswa Tanpa Kelas",
    jurusan: "Informatika",
    semester: 1,
  });
  prisma.kelas.findUnique = async ({ where }) => ({ id: where.id, kode: "IF101", nama: "Algoritma" });
  prisma.kelasMahasiswa.findUnique = async () => null;
  prisma.attendance.findFirst = async () => null;
  prisma.attendance.findMany = async () => [];
  prisma.attendance.aggregate = async () => ({ _max: { pertemuanKe: 0 } });
  prisma.attendance.create = async ({ data }) => ({
    id: "attendance-test",
    ...data,
    mahasiswa: { nim: "202401009", name: "Mahasiswa Tanpa Kelas", jurusan: "Informatika", semester: 1 },
    kelas: data.kelasId ? { id: data.kelasId, kode: "IF101", nama: "Algoritma" } : null,
  });
  prisma.attendance.update = async ({ data }) => ({
    id: "attendance-test",
    ...data,
    mahasiswa: { nim: "202401009", name: "Mahasiswa Tanpa Kelas", jurusan: "Informatika", semester: 1 },
    kelas: data.kelasId ? { id: data.kelasId, kode: "IF101", nama: "Algoritma" } : null,
  });
  prisma.jadwalKelas.findMany = async () => [];
  prisma.jadwalKelas.findFirst = async () => null;
  prisma.notification.create = async () => ({ id: "notification-test" });
  geofence.setActiveGeofence({ kelasId: "global", isActive: false, sessionOpen: true, pin: "15710" });
  geofence.setActiveGeofence({ kelasId: "kelas-aktif", isActive: false, sessionOpen: true, pin: "111111" });
});

async function post(path, body) {
  const token = jwt.sign(
    { id: "mhs-no-class", nim: "202401009", role: "MAHASISWA" },
    process.env.JWT_SECRET
  );
  return fetch(`${baseUrl}/api/attendance/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ mahasiswaId: "mhs-no-class", ...body }),
  });
}

describe("Attendance enrollment gate", () => {
  it("does not inherit a global open session or PIN into an unconfigured class", () => {
    geofence.setActiveGeofence({ kelasId: "global", isActive: false, sessionOpen: true, pin: "999999" });
    const session = geofence.getActiveGeofence("kelas-belum-dibuka");

    assert.strictEqual(session.sessionOpen, false);
    assert.strictEqual(session.pin, null);
  });

  it("rejects selfie check-in when no class is selected", async () => {
    const response = await post("check-in", {
      photo: "data:image/jpeg;base64,dGVzdA==",
      latitude: -6.89042,
      longitude: 107.61031,
      isMocked: false,
      accuracy: 5,
      deviceTimestamp: new Date().toISOString(),
    });

    const body = await response.json();
    assert.strictEqual(response.status, 403);
    assert.strictEqual(body.success, false);
  });

  it("rejects selfie check-in when the student is not enrolled in the selected class", async () => {
    const response = await post("check-in", {
      kelasId: "kelas-aktif",
      photo: "data:image/jpeg;base64,dGVzdA==",
      latitude: -6.89042,
      longitude: 107.61031,
      isMocked: false,
      accuracy: 5,
      deviceTimestamp: new Date().toISOString(),
    });

    assert.strictEqual(response.status, 403);
  });

  it("rejects selfie check-in when the selected class has no explicitly opened session", async () => {
    prisma.kelasMahasiswa.findUnique = async () => ({ id: "enrollment-1" });

    const response = await post("check-in", {
      kelasId: "kelas-belum-dibuka",
      photo: "data:image/jpeg;base64,dGVzdA==",
      latitude: -6.89042,
      longitude: 107.61031,
      isMocked: false,
      accuracy: 5,
      deviceTimestamp: new Date().toISOString(),
    });

    assert.strictEqual(response.status, 403);
  });

  it("rejects QR/PIN check-in when the student is not enrolled in the class", async () => {
    const response = await post("qr-check-in", {
      kelasId: "kelas-aktif",
      pin: "111111",
      latitude: -6.89042,
      longitude: 107.61031,
      isMocked: false,
      accuracy: 5,
      deviceTimestamp: new Date().toISOString(),
    });

    const body = await response.json();
    assert.strictEqual(response.status, 403);
    assert.strictEqual(body.success, false);
  });

  it("rejects QR/PIN check-in when the class session is closed", async () => {
    prisma.kelasMahasiswa.findUnique = async () => ({ id: "enrollment-1" });
    geofence.setActiveGeofence({ kelasId: "kelas-tidak-aktif", isActive: false, sessionOpen: false, pin: "222222" });

    const response = await post("qr-check-in", {
      kelasId: "kelas-tidak-aktif",
      pin: "222222",
      latitude: -6.89042,
      longitude: 107.61031,
      isMocked: false,
      accuracy: 5,
      deviceTimestamp: new Date().toISOString(),
    });

    const body = await response.json();
    assert.strictEqual(response.status, 403);
    assert.strictEqual(body.success, false);
  });

  it("allows QR/PIN check-in only for an enrolled student during an open class session", async () => {
    prisma.kelasMahasiswa.findUnique = async () => ({ id: "enrollment-1" });

    const response = await post("qr-check-in", {
      kelasId: "kelas-aktif",
      pin: "111111",
      latitude: -6.89042,
      longitude: 107.61031,
      isMocked: false,
      accuracy: 5,
      deviceTimestamp: new Date().toISOString(),
    });

    assert.strictEqual(response.status, 201);
  });

  it("rejects check-in through the global fallback session without a class", async () => {
    const response = await post("qr-check-in", {
      pin: "15710",
      latitude: -6.89042,
      longitude: 107.61031,
      isMocked: false,
      accuracy: 5,
      deviceTimestamp: new Date().toISOString(),
    });

    const body = await response.json();
    assert.strictEqual(response.status, 403);
    assert.strictEqual(body.success, false);
  });
});
