/**
 * sessionSweep.js
 * Penutupan sesi presensi otomatis: sesi kelas yang jadwalnya sudah melewati
 * jam selesai WIB ditutup sendiri, tanpa menunggu dosen menekan "Tutup sesi".
 */

const prisma = require("./prisma");
const { getActiveGeofence, setActiveGeofence } = require("./geofence");
const {
  getWibContext,
  evaluateSessionWindow,
  formatMinutes,
} = require("./sessionWindow");

const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * True bila sesi ditutup pada hari WIB yang berbeda dari `now`.
 * Sesi yang ditutup kemarin tidak boleh mengunci kelas hari ini.
 */
function isStaleClose(session, now) {
  if (!session.closedAt) return false;
  const closedAt = new Date(session.closedAt);
  if (Number.isNaN(closedAt.getTime())) return false;
  return getWibContext(closedAt).dateKey !== getWibContext(now).dateKey;
}

/**
 * Sinkronkan status buka/tutup satu sesi kelas dengan jendela jadwalnya.
 *
 * - Jadwal hari ini sudah lewat jam selesai -> sesi ditutup otomatis.
 * - Sesi yang ditutup pada hari sebelumnya -> dibuka kembali (penutupan
 *   berlaku per hari; status tidak lagi ter-reset oleh restart server).
 * - Tidak ada jadwal hari ini -> status dibiarkan (kelas pengganti / ad-hoc).
 *
 * Sesi yang ditutup manual oleh dosen hanya berlaku untuk hari itu dan tidak
 * dibuka ulang pada hari yang sama.
 *
 * @returns {{ closed: boolean, reopened: boolean, jamSelesai?: string }}
 */
function syncSessionState(kelas, now = new Date()) {
  const session = getActiveGeofence(kelas.id);
  const window = evaluateSessionWindow(kelas.jadwals || [], now);

  if (session.sessionOpen === false) {
    // Sudah tertutup; yang tersisa hanya membereskan penanda penutupan.
    if (window.status === "CLOSED") {
      if (!session.closedAutomatically) {
        setActiveGeofence({
          kelasId: kelas.id,
          kelasNama: kelas.nama,
          closedAutomatically: true,
          closedAt: session.closedAt || now.toISOString(),
        });
      }
      return { closed: false, reopened: false };
    }

    if (isStaleClose(session, now)) {
      setActiveGeofence({
        kelasId: kelas.id,
        kelasNama: kelas.nama,
        sessionOpen: true,
      });
      return { closed: false, reopened: true };
    }

    return { closed: false, reopened: false };
  }

  if (window.status === "CLOSED") {
    setActiveGeofence({
      kelasId: kelas.id,
      kelasNama: kelas.nama,
      sessionOpen: false,
      closedAutomatically: true,
      closedAt: now.toISOString(),
    });
    return { closed: true, reopened: false, jamSelesai: formatMinutes(window.endMinutes) };
  }

  return { closed: false, reopened: false };
}

/**
 * Sapu semua kelas dan sinkronkan status sesinya terhadap jadwal hari ini.
 */
async function syncAllSessionStates(now = new Date()) {
  const { hari } = getWibContext(now);

  const kelasList = await prisma.kelas.findMany({
    select: {
      id: true,
      nama: true,
      jadwals: {
        where: { hari },
        select: { hari: true, jamMulai: true, jamSelesai: true },
      },
    },
  });

  const closed = [];
  const reopened = [];

  for (const kelas of kelasList) {
    const result = syncSessionState(kelas, now);
    if (result.closed) {
      closed.push({ kelasId: kelas.id, nama: kelas.nama, jamSelesai: result.jamSelesai });
    }
    if (result.reopened) {
      reopened.push({ kelasId: kelas.id, nama: kelas.nama });
    }
  }

  return { closed, reopened };
}

/**
 * Jalankan sweep saat server start lalu berkala tiap menit.
 */
function startSessionSweepJob(intervalMs = DEFAULT_SWEEP_INTERVAL_MS) {
  const run = async () => {
    try {
      const { closed, reopened } = await syncAllSessionStates();
      for (const item of closed) {
        console.log(
          `⏱️  [SESI] Sesi presensi ${item.nama} ditutup otomatis (jadwal selesai ${item.jamSelesai} WIB).`
        );
      }
      for (const item of reopened) {
        console.log(`▶️  [SESI] Sesi presensi ${item.nama} dibuka otomatis sesuai jadwal hari ini.`);
      }
    } catch (err) {
      console.error("[SESI] Gagal menyinkronkan status sesi:", err.message);
    }
  };

  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return timer;
}

module.exports = {
  DEFAULT_SWEEP_INTERVAL_MS,
  syncSessionState,
  syncAllSessionStates,
  startSessionSweepJob,
};
