/**
 * sessionWindow.js
 * Batas waktu sesi presensi berdasarkan jadwal kelas (WIB).
 * Satu-satunya sumber kebenaran untuk: kapan mahasiswa boleh check-in,
 * kapan sesi harus ditutup otomatis, dan kapan dosen tidak boleh membukanya.
 */

const prisma = require("./prisma");

const HARI_MAP = ["MINGGU", "SENIN", "SELASA", "RABU", "KAMIS", "JUMAT", "SABTU"];

// Mahasiswa boleh check-in paling cepat sekian menit sebelum jam mulai,
// supaya kelas yang dimulai lebih awal tetap terlayani.
const GRACE_BEFORE_START_MINUTES = 15;

/** "08:00" -> 480. Null bila format tidak valid. */
function timeToMinutes(value) {
  if (!value) return null;
  const parts = String(value).trim().replace(".", ":").split(":");
  const hour = parseInt(parts[0], 10);
  const minute = parseInt(parts[1], 10);
  if (Number.isNaN(hour) || Number.isNaN(minute)) return null;
  return hour * 60 + minute;
}

/** Jam dinding WIB untuk `now`: hari (enum Hari) dan menit sejak 00:00. */
function getWibContext(now = new Date()) {
  const jakarta = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Jakarta" }));
  return {
    dayIndex: jakarta.getDay(),
    hari: HARI_MAP[jakarta.getDay()],
    minutes: jakarta.getHours() * 60 + jakarta.getMinutes(),
    dateKey: `${jakarta.getFullYear()}-${String(jakarta.getMonth() + 1).padStart(2, "0")}-${String(
      jakarta.getDate()
    ).padStart(2, "0")}`,
  };
}

/**
 * Evaluasi jendela presensi sebuah kelas terhadap `now`.
 *
 * Multi-jadwal di hari yang sama digabung menjadi satu jendela
 * (jam mulai paling awal sampai jam selesai paling akhir), karena sesi
 * geofence berlaku per kelas, bukan per slot jadwal.
 *
 * @returns {{
 *   status: "NO_SCHEDULE" | "BEFORE" | "OPEN" | "CLOSED",
 *   hari: string,
 *   nowMinutes: number,
 *   startMinutes: number|null,
 *   endMinutes: number|null,
 * }}
 */
function evaluateSessionWindow(jadwalList = [], now = new Date()) {
  const { hari, minutes } = getWibContext(now);
  const base = { hari, nowMinutes: minutes, startMinutes: null, endMinutes: null };

  const windows = (jadwalList || [])
    .filter((jadwal) => String(jadwal?.hari || "").toUpperCase() === hari)
    .map((jadwal) => ({
      start: timeToMinutes(jadwal.jamMulai),
      end: timeToMinutes(jadwal.jamSelesai),
    }))
    .filter((window) => window.start !== null && window.end !== null);

  if (windows.length === 0) return { ...base, status: "NO_SCHEDULE" };

  const startMinutes = Math.min(...windows.map((window) => window.start));
  const endMinutes = Math.max(...windows.map((window) => window.end));
  const result = { ...base, startMinutes, endMinutes };

  if (minutes < startMinutes - GRACE_BEFORE_START_MINUTES) {
    return { ...result, status: "BEFORE" };
  }
  if (minutes > endMinutes) return { ...result, status: "CLOSED" };
  return { ...result, status: "OPEN" };
}

/** "HH:mm" dari menit sejak 00:00. */
function formatMinutes(minutes) {
  if (minutes === null || minutes === undefined) return "-";
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * Alasan penolakan check-in untuk sebuah kelas, atau null bila sesi terbuka.
 * Kelas tanpa jadwal hari ini dibiarkan lolos (kelas pengganti/ad-hoc).
 */
async function getCheckInBlockReason(kelasId, now = new Date()) {
  if (!kelasId || kelasId === "global") return null;

  const { hari } = getWibContext(now);
  const jadwals = await prisma.jadwalKelas.findMany({
    where: { kelasId, hari },
    select: { hari: true, jamMulai: true, jamSelesai: true },
  });

  const window = evaluateSessionWindow(jadwals, now);
  if (window.status === "CLOSED") {
    return `Sesi presensi sudah berakhir. Jadwal kelas hari ini selesai pukul ${formatMinutes(
      window.endMinutes
    )} WIB.`;
  }
  if (window.status === "BEFORE") {
    return `Sesi presensi belum dibuka. Jadwal kelas hari ini dimulai pukul ${formatMinutes(
      window.startMinutes
    )} WIB.`;
  }
  return null;
}

module.exports = {
  HARI_MAP,
  GRACE_BEFORE_START_MINUTES,
  timeToMinutes,
  getWibContext,
  evaluateSessionWindow,
  formatMinutes,
  getCheckInBlockReason,
};
