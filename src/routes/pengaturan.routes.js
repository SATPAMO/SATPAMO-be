const express = require("express");
const { body, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate } = require("../middleware/auth");
const {
  DEFAULT_PENGATURAN,
  EDITABLE_FIELDS,
  normalizePengaturan,
  getPengaturanKuota,
  recordAudit,
} = require("../lib/pengaturanKuota");
const { setActiveGeofence, getActiveGeofence } = require("../lib/geofence");

const router = express.Router();

router.use(authenticate);

// ─── Helper: Cek Otoritas Akses Kelas ─────────────────────────────────────────
async function resolveKelas(kelasId, user) {
  if (!kelasId) {
    return { error: { status: 400, message: "Parameter kelasId wajib disertakan." } };
  }

  const kelas = await prisma.kelas.findUnique({
    where: { id: kelasId },
    select: { id: true, nama: true, kode: true, dosenId: true },
  });

  if (!kelas) {
    return { error: { status: 404, message: "Kelas tidak ditemukan." } };
  }

  if (user.role !== "ADMIN" && kelas.dosenId !== user.id) {
    return {
      error: {
        status: 403,
        message: "Anda tidak memiliki hak akses ke pengaturan kelas ini.",
      },
    };
  }

  return { kelas };
}

function toPlain(setting) {
  return {
    kelasId: setting.kelasId,
    minAttendancePercent: setting.minAttendancePercent,
    toleranceMinutes: setting.toleranceMinutes,
    lateConversionPolicy: setting.lateConversionPolicy,
    maxAlphaSessions: setting.maxAlphaSessions,
    suratDokterMaxDays: setting.suratDokterMaxDays,
    notifyCritical: setting.notifyCritical,
    notifyWaliBaak: setting.notifyWaliBaak,
    geofenceRadius: setting.geofenceRadius,
    geofenceLatitude: setting.geofenceLatitude,
    geofenceLongitude: setting.geofenceLongitude,
    qrIntervalSeconds: setting.qrIntervalSeconds,
    deviceFingerprinting: setting.deviceFingerprinting,
    updatedBy: setting.updatedBy || null,
    updatedAt: setting.updatedAt,
  };
}

/**
 * Terapkan radius & koordinat setting ke geofence aktif kelas.
 * Hanya menyentuh lokasi; status aktif/nonaktif tetap kendali dosen di dashboard.
 */
function syncGeofence(kelas, setting) {
  const active = getActiveGeofence(kelas.id);
  setActiveGeofence({
    kelasId: kelas.id,
    kelasNama: kelas.nama,
    latitude: setting.geofenceLatitude,
    longitude: setting.geofenceLongitude,
    radius: setting.geofenceRadius,
    isActive: active?.isActive ?? true,
    ruangan: active?.ruangan,
    pin: active?.pin,
    qrNonce: active?.qrNonce,
    qrTimestamp: active?.qrTimestamp,
  });
}

// ─── GET /api/pengaturan/kuota?kelasId= ───────────────────────────────────────
router.get("/kuota", async (req, res) => {
  const { kelasId } = req.query;

  try {
    const { error, kelas } = await resolveKelas(kelasId, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const setting = await getPengaturanKuota(kelas.id);
    return res.json({ success: true, data: toPlain(setting) });
  } catch (err) {
    console.error("[PENGATURAN] GET kuota:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat pengaturan kuota." });
  }
});

// ─── PUT /api/pengaturan/kuota?kelasId= ───────────────────────────────────────
const updateValidation = [
  body("minAttendancePercent").optional().isInt({ min: 0, max: 100 }),
  body("toleranceMinutes").optional().isInt({ min: 0, max: 120 }),
  body("maxAlphaSessions").optional().isInt({ min: 0, max: 16 }),
  body("suratDokterMaxDays").optional().isInt({ min: 0, max: 30 }),
  body("geofenceRadius").optional().isInt({ min: 10, max: 5000 }),
  body("qrIntervalSeconds").optional().isInt({ min: 5, max: 300 }),
  body("geofenceLatitude").optional().isFloat({ min: -90, max: 90 }),
  body("geofenceLongitude").optional().isFloat({ min: -180, max: 180 }),
  body("lateConversionPolicy").optional().isIn(["ALPHA", "TOLERANSI", "MANUAL"]),
];

router.put("/kuota", updateValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { kelasId } = req.query;
  const payload = req.body || {};

  try {
    const { error, kelas } = await resolveKelas(kelasId, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const incoming = Object.keys(payload).filter((key) => EDITABLE_FIELDS.includes(key));
    if (incoming.length === 0) {
      return res.status(400).json({ success: false, message: "Tidak ada field pengaturan yang dikirim." });
    }

    const before = await getPengaturanKuota(kelas.id);
    const normalized = normalizePengaturan(payload);

    const changes = Object.entries(normalized)
      .filter(([field, value]) => String(before[field]) !== String(value))
      .map(([field, value]) => ({ field, oldValue: before[field], newValue: value }));

    const updated = await prisma.pengaturanKuota.update({
      where: { kelasId: kelas.id },
      data: { ...normalized, updatedBy: req.user.email || req.user.username || null },
    });

    await recordAudit({
      kelasId: kelas.id,
      actorId: req.user.id,
      actorName: req.user.email || req.user.username,
      changes,
    });

    syncGeofence(kelas, updated);

    return res.json({
      success: true,
      message: changes.length > 0 ? "Pengaturan kuota tersimpan." : "Tidak ada perubahan.",
      data: toPlain(updated),
    });
  } catch (err) {
    console.error("[PENGATURAN] PUT kuota:", err);
    return res.status(500).json({ success: false, message: "Gagal menyimpan pengaturan kuota." });
  }
});

// ─── POST /api/pengaturan/kuota/reset?kelasId= ────────────────────────────────
router.post("/kuota/reset", async (req, res) => {
  const { kelasId } = req.query;

  try {
    const { error, kelas } = await resolveKelas(kelasId, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const before = await getPengaturanKuota(kelas.id);

    const changes = EDITABLE_FIELDS
      .filter((field) => String(before[field]) !== String(DEFAULT_PENGATURAN[field]))
      .map((field) => ({ field, oldValue: before[field], newValue: DEFAULT_PENGATURAN[field] }));

    const updated = await prisma.pengaturanKuota.update({
      where: { kelasId: kelas.id },
      data: { ...DEFAULT_PENGATURAN, updatedBy: req.user.email || req.user.username || null },
    });

    await recordAudit({
      kelasId: kelas.id,
      actorId: req.user.id,
      actorName: req.user.email || req.user.username,
      changes,
    });

    syncGeofence(kelas, updated);

    return res.json({
      success: true,
      message: "Pengaturan dikembalikan ke standar BAAK.",
      data: toPlain(updated),
    });
  } catch (err) {
    console.error("[PENGATURAN] POST reset:", err);
    return res.status(500).json({ success: false, message: "Gagal mereset pengaturan kuota." });
  }
});

// ─── GET /api/pengaturan/kuota/audit?kelasId=&limit= ──────────────────────────
router.get("/kuota/audit", async (req, res) => {
  const { kelasId } = req.query;
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));

  try {
    const { error, kelas } = await resolveKelas(kelasId, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const entries = await prisma.pengaturanKuotaAudit.findMany({
      where: { kelasId: kelas.id },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    return res.json({
      success: true,
      data: entries.map((entry) => ({
        id: entry.id,
        field: entry.field,
        oldValue: entry.oldValue,
        newValue: entry.newValue,
        actorName: entry.actorName,
        createdAt: entry.createdAt,
      })),
    });
  } catch (err) {
    console.error("[PENGATURAN] GET audit:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat audit trail." });
  }
});

module.exports = router;
