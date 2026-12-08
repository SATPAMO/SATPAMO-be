/**
 * pengaturanKuota.js
 * Akses aturan kehadiran per kelas (tabel pengaturan_kuota) yang dipakai
 * halaman Pengaturan Kuota, Statistik Kelas, dan validasi presensi.
 */

const prisma = require("./prisma");

// Default mengikuti standar BAAK yang ditampilkan di halaman Pengaturan Kuota.
const DEFAULT_PENGATURAN = Object.freeze({
  minAttendancePercent: 75,
  toleranceMinutes: 15,
  lateConversionPolicy: "ALPHA",
  maxAlphaSessions: 3,
  suratDokterMaxDays: 3,
  notifyCritical: true,
  notifyWaliBaak: false,
  geofenceRadius: 100,
  geofenceLatitude: -7.9683715,
  geofenceLongitude: 112.5925326,
  qrIntervalSeconds: 30,
  deviceFingerprinting: false,
});

const EDITABLE_FIELDS = Object.keys(DEFAULT_PENGATURAN);

const NUMERIC_INT_FIELDS = new Set([
  "minAttendancePercent",
  "toleranceMinutes",
  "maxAlphaSessions",
  "suratDokterMaxDays",
  "geofenceRadius",
  "qrIntervalSeconds",
]);

const NUMERIC_FLOAT_FIELDS = new Set(["geofenceLatitude", "geofenceLongitude"]);
const BOOLEAN_FIELDS = new Set(["notifyCritical", "notifyWaliBaak", "deviceFingerprinting"]);

function clampInt(value, min, max, fallback) {
  const num = parseInt(value, 10);
  if (Number.isNaN(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function clampFloat(value, min, max, fallback) {
  const num = parseFloat(value);
  if (Number.isNaN(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Normalisasi payload setting dari request menjadi kolom tabel.
 * Nilai di luar batas dipotong, tipe dipaksa sesuai kolom Prisma.
 */
function normalizePengaturan(payload = {}) {
  const result = {};

  for (const field of EDITABLE_FIELDS) {
    if (payload[field] === undefined) continue;

    if (NUMERIC_INT_FIELDS.has(field)) {
      const bounds = {
        minAttendancePercent: [0, 100],
        toleranceMinutes: [0, 120],
        maxAlphaSessions: [0, 16],
        suratDokterMaxDays: [0, 30],
        geofenceRadius: [10, 5000],
        qrIntervalSeconds: [5, 300],
      }[field];
      result[field] = clampInt(payload[field], bounds[0], bounds[1], DEFAULT_PENGATURAN[field]);
      continue;
    }

    if (NUMERIC_FLOAT_FIELDS.has(field)) {
      result[field] =
        field === "geofenceLatitude"
          ? clampFloat(payload[field], -90, 90, DEFAULT_PENGATURAN[field])
          : clampFloat(payload[field], -180, 180, DEFAULT_PENGATURAN[field]);
      continue;
    }

    if (BOOLEAN_FIELDS.has(field)) {
      result[field] = Boolean(payload[field]);
      continue;
    }

    if (field === "lateConversionPolicy") {
      const allowed = ["ALPHA", "TOLERANSI", "MANUAL"];
      const value = String(payload[field] || "").toUpperCase();
      result[field] = allowed.includes(value) ? value : DEFAULT_PENGATURAN[field];
    }
  }

  return result;
}

/**
 * Ambil setting kelas; buat baris default bila belum ada.
 */
async function getPengaturanKuota(kelasId) {
  if (!kelasId) return { ...DEFAULT_PENGATURAN };

  const existing = await prisma.pengaturanKuota.findUnique({ where: { kelasId } });
  if (existing) return existing;

  return prisma.pengaturanKuota.create({
    data: { kelasId, ...DEFAULT_PENGATURAN },
  });
}

/**
 * Toleransi keterlambatan kelas; dipakai jalur check-in QR & selfie.
 */
async function getToleranceMinutes(kelasId) {
  if (!kelasId) return DEFAULT_PENGATURAN.toleranceMinutes;
  const setting = await prisma.pengaturanKuota.findUnique({
    where: { kelasId },
    select: { toleranceMinutes: true },
  });
  return setting?.toleranceMinutes ?? DEFAULT_PENGATURAN.toleranceMinutes;
}

/**
 * Interval rotasi QR kelas (detik).
 */
async function getQrIntervalSeconds(kelasId) {
  if (!kelasId) return DEFAULT_PENGATURAN.qrIntervalSeconds;
  const setting = await prisma.pengaturanKuota.findUnique({
    where: { kelasId },
    select: { qrIntervalSeconds: true },
  });
  return setting?.qrIntervalSeconds ?? DEFAULT_PENGATURAN.qrIntervalSeconds;
}

/**
 * Catat perubahan setting ke audit trail.
 */
async function recordAudit({ kelasId, actorId, actorName, changes }) {
  if (!changes || changes.length === 0) return;
  await prisma.pengaturanKuotaAudit.createMany({
    data: changes.map((change) => ({
      kelasId,
      actorId: actorId || null,
      actorName: actorName || null,
      field: change.field,
      oldValue: change.oldValue === null || change.oldValue === undefined ? null : String(change.oldValue),
      newValue: change.newValue === null || change.newValue === undefined ? null : String(change.newValue),
    })),
  });
}

module.exports = {
  DEFAULT_PENGATURAN,
  EDITABLE_FIELDS,
  normalizePengaturan,
  getPengaturanKuota,
  getToleranceMinutes,
  getQrIntervalSeconds,
  recordAudit,
};
