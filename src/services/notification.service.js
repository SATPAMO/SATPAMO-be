const prisma = require("../lib/prisma");

const HARI_MAP = ["MINGGU", "SENIN", "SELASA", "RABU", "KAMIS", "JUMAT", "SABTU"];

function getJakartaDateParts(date = new Date()) {
  const dateStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
  }).format(date);

  const jakartaNow = new Date(
    date.toLocaleString("en-US", { timeZone: "Asia/Jakarta" })
  );
  const hari = HARI_MAP[jakartaNow.getDay()];
  const startOfDayWIB = new Date(`${dateStr}T00:00:00+07:00`);

  return { dateStr, hari, startOfDayWIB };
}

/**
 * Buat satu notifikasi untuk seorang mahasiswa.
 */
async function createStudentNotification({
  mahasiswaId,
  kelasId = null,
  sender = "Sistem",
  title,
  categoryTag = "SISTEM",
  body,
  type = "SISTEM",
  timeSchedule = null,
  classMode = null,
  roomLocation = null,
  actionLabel = null,
  actionUrl = null,
}) {
  if (!mahasiswaId || !title || !body) return null;

  return prisma.notification.create({
    data: {
      mahasiswaId,
      kelasId,
      sender,
      title,
      categoryTag,
      body,
      type: type === "DOSEN" ? "DOSEN" : "SISTEM",
      timeSchedule,
      classMode,
      roomLocation,
      actionLabel,
      actionUrl,
    },
  });
}

/**
 * Kirim notifikasi ke seluruh mahasiswa yang terdaftar di sebuah kelas.
 * Jika skipRecentMinutes > 0, lewati jika baru dikirim notifikasi yang sama untuk kelas tersebut.
 */
async function notifyKelasStudents({
  kelasId,
  sender,
  title,
  categoryTag,
  body,
  type = "DOSEN",
  timeSchedule = null,
  classMode = null,
  roomLocation = null,
  actionLabel = null,
  actionUrl = null,
  skipRecentMinutes = 0,
}) {
  if (!kelasId || kelasId === "global" || !title || !body) {
    return { count: 0 };
  }

  const kelas = await prisma.kelas.findUnique({
    where: { id: kelasId },
    include: {
      dosen: { select: { username: true } },
      mahasiswas: { select: { mahasiswaId: true } },
    },
  });

  if (!kelas || kelas.mahasiswas.length === 0) {
    return { count: 0 };
  }

  if (skipRecentMinutes > 0) {
    const cutoff = new Date(Date.now() - skipRecentMinutes * 60 * 1000);
    const recent = await prisma.notification.findFirst({
      where: {
        kelasId,
        categoryTag,
        createdAt: { gte: cutoff },
      },
      select: { id: true },
    });
    if (recent) {
      return { count: 0, skipped: true };
    }
  }

  const resolvedSender = sender || kelas.dosen?.username || "Dosen";
  const rows = kelas.mahasiswas.map((km) => ({
    mahasiswaId: km.mahasiswaId,
    kelasId,
    sender: resolvedSender,
    title,
    categoryTag: categoryTag || `${kelas.nama} • Info Kelas`,
    body,
    type: type === "SISTEM" ? "SISTEM" : "DOSEN",
    timeSchedule,
    classMode,
    roomLocation,
    actionLabel,
    actionUrl,
  }));

  const result = await prisma.notification.createMany({ data: rows });
  return { count: result.count };
}

/**
 * Buat pengingat kelas hari ini secara otomatis (sekali per hari per kelas)
 * berdasarkan jadwal kelas yang diikuti mahasiswa.
 */
async function ensureTodayScheduleReminders(mahasiswaId) {
  if (!mahasiswaId) return 0;

  const { hari, startOfDayWIB } = getJakartaDateParts();

  const enrollments = await prisma.kelasMahasiswa.findMany({
    where: { mahasiswaId },
    include: {
      kelas: {
        include: {
          jadwals: { where: { hari } },
        },
      },
    },
  });

  const existingToday = await prisma.notification.findMany({
    where: {
      mahasiswaId,
      categoryTag: "PENGINGAT KELAS",
      createdAt: { gte: startOfDayWIB },
    },
    select: { kelasId: true },
  });

  const alreadyRemindedKelas = new Set(
    existingToday.map((n) => n.kelasId).filter(Boolean)
  );

  const toCreate = [];
  for (const enrollment of enrollments) {
    const kelas = enrollment.kelas;
    if (!kelas || kelas.jadwals.length === 0) continue;
    if (alreadyRemindedKelas.has(kelas.id)) continue;

    const firstJadwal = kelas.jadwals[0];
    const isDaring =
      firstJadwal.ruangan &&
      firstJadwal.ruangan.toLowerCase().includes("daring");

    toCreate.push({
      mahasiswaId,
      kelasId: kelas.id,
      sender: "Sistem",
      title: `Kelas ${kelas.nama} Hari Ini`,
      categoryTag: "PENGINGAT KELAS",
      body: `Ada kelas ${kelas.nama} (${kelas.kode}) hari ini pukul ${firstJadwal.jamMulai}-${firstJadwal.jamSelesai} WIB. Jangan lupa presensi.`,
      type: "SISTEM",
      timeSchedule: `${firstJadwal.jamMulai}-${firstJadwal.jamSelesai} WIB`,
      classMode: isDaring ? "Daring" : "Luring",
      roomLocation: firstJadwal.ruangan || null,
    });
    alreadyRemindedKelas.add(kelas.id);
  }

  if (toCreate.length === 0) return 0;
  const created = await prisma.notification.createMany({ data: toCreate });
  return created.count;
}

module.exports = {
  createStudentNotification,
  notifyKelasStudents,
  ensureTodayScheduleReminders,
  getJakartaDateParts,
};
