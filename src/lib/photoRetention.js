/**
 * photoRetention.js
 * Retensi foto selfie presensi: foto disimpan maksimal 24 jam, lalu dihapus
 * otomatis dari database (kolom `photo` satu-satunya tempat foto disimpan).
 */

const prisma = require("./prisma");

const DEFAULT_RETENTION_HOURS = 24;
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Lama retensi foto (jam). Bisa diubah lewat PHOTO_RETENTION_HOURS.
 */
function getRetentionHours() {
  const hours = parseFloat(process.env.PHOTO_RETENTION_HOURS);
  return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_RETENTION_HOURS;
}

/**
 * Batas waktu: record dengan checkIn lebih tua dari ini fotonya sudah kedaluwarsa.
 */
function getRetentionCutoff(now = new Date()) {
  return new Date(now.getTime() - getRetentionHours() * 60 * 60 * 1000);
}

/**
 * Kosongkan kolom photo untuk record yang sudah melewati masa retensi.
 * Record lama tetap utuh, hanya lampiran fotonya yang dihapus.
 *
 * @returns {Promise<number>} jumlah foto yang dihapus
 */
async function purgeExpiredPhotos(now = new Date()) {
  const cutoff = getRetentionCutoff(now);

  const result = await prisma.attendance.updateMany({
    where: {
      photo: { not: null },
      OR: [
        { checkIn: { lt: cutoff } },
        { checkIn: null, createdAt: { lt: cutoff } },
      ],
    },
    data: { photo: null },
  });

  return result.count;
}

/**
 * Jalankan pembersihan saat server start lalu berkala tiap 15 menit.
 */
function startPhotoRetentionJob() {
  const run = async () => {
    try {
      const deleted = await purgeExpiredPhotos();
      if (deleted > 0) {
        console.log(`🧹 [RETENSI] ${deleted} foto presensi (> ${getRetentionHours()} jam) telah dihapus.`);
      }
    } catch (err) {
      console.error("[RETENSI] Gagal menghapus foto kedaluwarsa:", err.message);
    }
  };

  run();
  const timer = setInterval(run, SWEEP_INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = {
  DEFAULT_RETENTION_HOURS,
  getRetentionHours,
  getRetentionCutoff,
  purgeExpiredPhotos,
  startPhotoRetentionJob,
};
