const express = require("express");
const multer = require("multer");
const prisma = require("../lib/prisma");
const { authenticate } = require("../middleware/auth");
const { createStudentNotification } = require("../services/notification.service");
const { getPengaturanKuota } = require("../lib/pengaturanKuota");

const router = express.Router();

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
]);
const JENIS_VALID = new Set(["IZIN", "SAKIT", "CUTI"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = { IZIN: 7, SAKIT: 30, CUTI: 30 };

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES },
});

/** Bungkus multer agar error ukuran file dibalas sebagai JSON, bukan 500. */
function uploadSingle(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        success: false,
        message: "Ukuran lampiran maksimal 5 MB.",
      });
    }
    return res.status(400).json({
      success: false,
      message: "Lampiran tidak dapat dibaca.",
    });
  });
}

function parseDateOnly(value) {
  const str = String(value || "").slice(0, 10);
  if (!DATE_RE.test(str)) return null;
  const date = new Date(`${str}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatDateOnly(date) {
  return date.toISOString().slice(0, 10);
}

function countDays(start, end) {
  return Math.floor((end.getTime() - start.getTime()) / 86400000) + 1;
}

function eachDate(start, end) {
  const dates = [];
  for (let time = start.getTime(); time <= end.getTime(); time += 86400000) {
    dates.push(new Date(time));
  }
  return dates;
}

function serialize(row, { withFile = false } = {}) {
  const data = {
    id: row.id,
    mahasiswaId: row.mahasiswaId,
    kelasId: row.kelasId,
    jenis: row.jenis,
    status: row.status,
    tanggalMulai: formatDateOnly(row.tanggalMulai),
    tanggalSelesai: formatDateOnly(row.tanggalSelesai),
    alasan: row.alasan,
    catatanDosen: row.catatanDosen,
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt,
    fileName: row.fileName,
    fileMime: row.fileMime,
    hasFile: Boolean(row.fileData || row.fileName),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };

  if (row.mahasiswa) {
    data.mahasiswa = {
      id: row.mahasiswa.id,
      nim: row.mahasiswa.nim,
      name: row.mahasiswa.name,
      jurusan: row.mahasiswa.jurusan,
      semester: row.mahasiswa.semester,
    };
  }
  if (row.kelas) {
    data.kelas = {
      id: row.kelas.id,
      kode: row.kelas.kode,
      nama: row.kelas.nama,
    };
  }
  if (withFile && row.fileData) {
    data.fileData = row.fileData;
  }
  return data;
}

async function canReview(user, row) {
  if (user.role === "ADMIN") return true;
  if (user.role !== "DOSEN") return false;
  const kelas = await prisma.kelas.findUnique({
    where: { id: row.kelasId },
    select: { dosenId: true },
  });
  return kelas?.dosenId === user.id;
}

router.use(authenticate);

// ─── POST /api/pengajuan-izin ────────────────────────────────────────────────
// Mahasiswa mengajukan izin/sakit/cuti. Lampiran opsional (wajib untuk SAKIT).
router.post("/", uploadSingle, async (req, res) => {
  if (req.user.role !== "MAHASISWA") {
    return res.status(403).json({
      success: false,
      message: "Hanya mahasiswa yang dapat mengajukan izin.",
    });
  }

  const kelasId = String(req.body.kelasId || "").trim();
  const jenis = String(req.body.jenis || "").trim().toUpperCase();
  const alasan = String(req.body.alasan || "").trim();
  const tanggalMulai = parseDateOnly(req.body.tanggalMulai);
  const tanggalSelesai = parseDateOnly(req.body.tanggalSelesai || req.body.tanggalMulai);

  if (!kelasId) {
    return res.status(400).json({ success: false, message: "Pilih mata kuliah terlebih dahulu." });
  }
  if (!JENIS_VALID.has(jenis)) {
    return res.status(400).json({ success: false, message: "Jenis pengajuan tidak valid." });
  }
  if (!tanggalMulai || !tanggalSelesai) {
    return res.status(400).json({ success: false, message: "Tanggal pengajuan tidak valid." });
  }
  if (tanggalSelesai < tanggalMulai) {
    return res.status(400).json({
      success: false,
      message: "Tanggal selesai tidak boleh sebelum tanggal mulai.",
    });
  }
  if (alasan.length < 5) {
    return res.status(400).json({
      success: false,
      message: "Alasan pengajuan minimal 5 karakter.",
    });
  }

  const days = countDays(tanggalMulai, tanggalSelesai);
  if (days > MAX_DAYS[jenis]) {
    return res.status(400).json({
      success: false,
      message: `Pengajuan ${jenis.toLowerCase()} maksimal ${MAX_DAYS[jenis]} hari.`,
    });
  }

  const today = parseDateOnly(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date())
  );
  if (tanggalSelesai < new Date(today.getTime() - 14 * 86400000)) {
    return res.status(400).json({
      success: false,
      message: "Pengajuan hanya dapat dibuat untuk 14 hari terakhir atau tanggal mendatang.",
    });
  }

  if (jenis === "SAKIT" && !req.file) {
    return res.status(400).json({
      success: false,
      message: "Surat dokter atau foto keterangan sakit wajib diunggah.",
    });
  }

  if (req.file && !ALLOWED_MIME.has(req.file.mimetype)) {
    return res.status(400).json({
      success: false,
      message: "Lampiran harus berupa foto (JPG/PNG/WebP) atau PDF.",
    });
  }

  try {
    const enrollment = await prisma.kelasMahasiswa.findFirst({
      where: { mahasiswaId: req.user.id, kelasId },
      select: { id: true },
    });
    if (!enrollment) {
      return res.status(403).json({
        success: false,
        message: "Anda tidak terdaftar pada mata kuliah tersebut.",
      });
    }

    const kelas = await prisma.kelas.findUnique({
      where: { id: kelasId },
      select: {
        id: true,
        nama: true,
        dosen: { select: { username: true } },
      },
    });
    if (!kelas) {
      return res.status(404).json({ success: false, message: "Kelas tidak ditemukan." });
    }

    // Mahasiswa yang sudah tercatat hadir/terlambat pada rentang tanggal
    // tersebut tidak boleh mengajukan izin untuk kelas yang sama.
    const alreadyPresent = await prisma.attendance.findFirst({
      where: {
        mahasiswaId: req.user.id,
        kelasId,
        date: { gte: tanggalMulai, lte: tanggalSelesai },
        status: { in: ["PRESENT", "LATE"] },
      },
      select: { date: true },
      orderBy: { date: "asc" },
    });
    if (alreadyPresent) {
      return res.status(409).json({
        success: false,
        message: `Anda sudah tercatat hadir pada tanggal ${formatDateOnly(
          alreadyPresent.date
        )} untuk mata kuliah ini, sehingga tidak dapat mengajukan izin.`,
      });
    }

    if (jenis === "SAKIT") {
      const pengaturan = await getPengaturanKuota(kelasId);
      const maxSurat = pengaturan.suratDokterMaxDays;
      if (maxSurat > 0 && days > maxSurat) {
        return res.status(400).json({
          success: false,
          message: `Batas surat dokter untuk kelas ini ${maxSurat} hari.`,
        });
      }
    }

    const overlapping = await prisma.pengajuanIzin.findFirst({
      where: {
        mahasiswaId: req.user.id,
        kelasId,
        status: { in: ["PENDING", "APPROVED"] },
        tanggalMulai: { lte: tanggalSelesai },
        tanggalSelesai: { gte: tanggalMulai },
      },
      select: { id: true, status: true },
    });
    if (overlapping) {
      return res.status(409).json({
        success: false,
        message:
          overlapping.status === "PENDING"
            ? "Masih ada pengajuan yang menunggu validasi pada rentang tanggal tersebut."
            : "Pengajuan pada rentang tanggal tersebut sudah disetujui.",
      });
    }

    const created = await prisma.pengajuanIzin.create({
      data: {
        mahasiswaId: req.user.id,
        kelasId,
        jenis,
        tanggalMulai,
        tanggalSelesai,
        alasan,
        fileName: req.file ? req.file.originalname.slice(0, 180) : null,
        fileMime: req.file ? req.file.mimetype : null,
        fileData: req.file ? req.file.buffer.toString("base64") : null,
      },
      include: {
        kelas: { select: { id: true, kode: true, nama: true } },
      },
    });

    createStudentNotification({
      mahasiswaId: req.user.id,
      kelasId,
      sender: "Sistem",
      title: "Pengajuan Izin Terkirim",
      categoryTag: "PENGAJUAN IZIN",
      body: `Pengajuan ${jenis.toLowerCase()} untuk ${kelas.nama} tanggal ${formatDateOnly(
        tanggalMulai
      )} s.d. ${formatDateOnly(tanggalSelesai)} menunggu validasi ${kelas.dosen?.username || "dosen"}.`,
      type: "SISTEM",
    }).catch((err) => console.error("[PENGAJUAN IZIN] notifikasi gagal:", err));

    return res.status(201).json({
      success: true,
      message: "Pengajuan berhasil dikirim dan menunggu validasi dosen.",
      data: serialize(created),
    });
  } catch (err) {
    console.error("[PENGAJUAN IZIN] POST / error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── GET /api/pengajuan-izin/mine ────────────────────────────────────────────
router.get("/mine", async (req, res) => {
  if (req.user.role !== "MAHASISWA") {
    return res.status(403).json({
      success: false,
      message: "Endpoint ini khusus akun mahasiswa.",
    });
  }

  try {
    const rows = await prisma.pengajuanIzin.findMany({
      where: { mahasiswaId: req.user.id },
      include: { kelas: { select: { id: true, kode: true, nama: true } } },
      omit: { fileData: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return res.json({ success: true, data: rows.map((row) => serialize(row)) });
  } catch (err) {
    console.error("[PENGAJUAN IZIN] GET /mine error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── GET /api/pengajuan-izin ─────────────────────────────────────────────────
// Dosen hanya melihat pengajuan pada kelas yang diampu; admin melihat semua.
router.get("/", async (req, res) => {
  if (!["DOSEN", "ADMIN"].includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      message: "Akses ditolak.",
    });
  }

  const status = String(req.query.status || "").toUpperCase();
  const search = String(req.query.search || "").trim();
  const kelasId = String(req.query.kelasId || "").trim();

  const baseWhere = {
    ...(req.user.role === "DOSEN" ? { kelas: { dosenId: req.user.id } } : {}),
    ...(kelasId ? { kelasId } : {}),
  };
  const where = {
    ...baseWhere,
    ...(status && ["PENDING", "APPROVED", "REJECTED"].includes(status) ? { status } : {}),
    ...(search
      ? {
          OR: [
            { mahasiswa: { name: { contains: search } } },
            { mahasiswa: { nim: { contains: search } } },
            { kelas: { nama: { contains: search } } },
          ],
        }
      : {}),
  };

  try {
    const [rows, grouped] = await Promise.all([
      prisma.pengajuanIzin.findMany({
        where,
        include: {
          mahasiswa: {
            select: { id: true, nim: true, name: true, jurusan: true, semester: true },
          },
          kelas: { select: { id: true, kode: true, nama: true } },
        },
        omit: { fileData: true },
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
        take: 200,
      }),
      prisma.pengajuanIzin.groupBy({
        by: ["status"],
        where: baseWhere,
        _count: { status: true },
      }),
    ]);

    const counts = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
    grouped.forEach((item) => {
      counts[item.status] = item._count.status;
    });

    return res.json({
      success: true,
      data: rows.map((row) => serialize(row)),
      counts,
    });
  } catch (err) {
    console.error("[PENGAJUAN IZIN] GET / error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── GET /api/pengajuan-izin/:id/file ────────────────────────────────────────
router.get("/:id/file", async (req, res) => {
  try {
    const row = await prisma.pengajuanIzin.findUnique({
      where: { id: req.params.id },
      select: {
        mahasiswaId: true,
        kelasId: true,
        fileName: true,
        fileMime: true,
        fileData: true,
      },
    });
    if (!row) {
      return res.status(404).json({ success: false, message: "Pengajuan tidak ditemukan." });
    }

    const allowed =
      req.user.id === row.mahasiswaId || (await canReview(req.user, row));
    if (!allowed) {
      return res.status(403).json({ success: false, message: "Akses ditolak." });
    }
    if (!row.fileData) {
      return res.status(404).json({ success: false, message: "Pengajuan tidak memiliki lampiran." });
    }

    const buffer = Buffer.from(row.fileData, "base64");
    res.setHeader("Content-Type", row.fileMime || "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${encodeURIComponent(row.fileName || "lampiran")}"`
    );
    res.setHeader("Cache-Control", "private, max-age=300");
    return res.send(buffer);
  } catch (err) {
    console.error("[PENGAJUAN IZIN] GET /:id/file error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── GET /api/pengajuan-izin/:id ─────────────────────────────────────────────
router.get("/:id", async (req, res) => {
  try {
    const row = await prisma.pengajuanIzin.findUnique({
      where: { id: req.params.id },
      include: {
        mahasiswa: {
          select: { id: true, nim: true, name: true, jurusan: true, semester: true },
        },
        kelas: { select: { id: true, kode: true, nama: true } },
      },
      omit: { fileData: true },
    });
    if (!row) {
      return res.status(404).json({ success: false, message: "Pengajuan tidak ditemukan." });
    }

    const allowed =
      req.user.id === row.mahasiswaId || (await canReview(req.user, row));
    if (!allowed) {
      return res.status(403).json({ success: false, message: "Akses ditolak." });
    }

    return res.json({ success: true, data: serialize(row) });
  } catch (err) {
    console.error("[PENGAJUAN IZIN] GET /:id error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── PATCH /api/pengajuan-izin/:id/review ────────────────────────────────────
router.patch("/:id/review", async (req, res) => {
  if (!["DOSEN", "ADMIN"].includes(req.user.role)) {
    return res.status(403).json({ success: false, message: "Akses ditolak." });
  }

  const status = String(req.body.status || "").toUpperCase();
  const catatanDosen = String(req.body.catatanDosen || "").trim();
  if (!["APPROVED", "REJECTED"].includes(status)) {
    return res.status(400).json({ success: false, message: "Status review tidak valid." });
  }

  try {
    const row = await prisma.pengajuanIzin.findUnique({
      where: { id: req.params.id },
      include: {
        mahasiswa: { select: { id: true, name: true } },
        kelas: { select: { id: true, nama: true } },
      },
    });
    if (!row) {
      return res.status(404).json({ success: false, message: "Pengajuan tidak ditemukan." });
    }
    if (!(await canReview(req.user, row))) {
      return res.status(403).json({ success: false, message: "Akses ditolak." });
    }
    if (row.status !== "PENDING") {
      return res.status(409).json({
        success: false,
        message: "Pengajuan ini sudah diproses.",
      });
    }

    const updated = await prisma.pengajuanIzin.update({
      where: { id: row.id },
      data: {
        status,
        catatanDosen: catatanDosen || null,
        reviewedBy: req.user.username || req.user.email || req.user.id,
        reviewedAt: new Date(),
      },
      include: {
        mahasiswa: {
          select: { id: true, nim: true, name: true, jurusan: true, semester: true },
        },
        kelas: { select: { id: true, kode: true, nama: true } },
      },
      omit: { fileData: true },
    });

    if (status === "APPROVED") {
      const attendanceStatus = row.jenis === "SAKIT" ? "SAKIT" : "IZIN";
      const notePrefix = row.jenis === "CUTI" ? "Cuti" : row.jenis === "SAKIT" ? "Sakit" : "Izin";
      const notes = `${notePrefix}: ${row.alasan}`.slice(0, 180);

      for (const date of eachDate(row.tanggalMulai, row.tanggalSelesai)) {
        const existing = await prisma.attendance.findFirst({
          where: { mahasiswaId: row.mahasiswaId, kelasId: row.kelasId, date },
          select: { id: true, status: true },
        });

        if (existing) {
          if (existing.status === "PRESENT" || existing.status === "LATE") continue;
          await prisma.attendance.update({
            where: { id: existing.id },
            data: { status: attendanceStatus, notes },
          });
        } else {
          await prisma.attendance.create({
            data: {
              mahasiswaId: row.mahasiswaId,
              kelasId: row.kelasId,
              date,
              status: attendanceStatus,
              notes,
            },
          });
        }
      }
    }

    createStudentNotification({
      mahasiswaId: row.mahasiswaId,
      kelasId: row.kelasId,
      sender: req.user.username || "Dosen",
      title:
        status === "APPROVED" ? "Pengajuan Izin Disetujui" : "Pengajuan Izin Ditolak",
      categoryTag: "PENGAJUAN IZIN",
      body:
        status === "APPROVED"
          ? `Pengajuan ${row.jenis.toLowerCase()} untuk ${row.kelas?.nama || "kelas"} disetujui${catatanDosen ? `: ${catatanDosen}` : "."}`
          : `Pengajuan ${row.jenis.toLowerCase()} untuk ${row.kelas?.nama || "kelas"} ditolak${catatanDosen ? `: ${catatanDosen}` : "."}`,
      type: "DOSEN",
    }).catch((err) => console.error("[PENGAJUAN IZIN] notifikasi review gagal:", err));

    return res.json({
      success: true,
      message:
        status === "APPROVED"
          ? "Pengajuan disetujui dan presensi mahasiswa diperbarui."
          : "Pengajuan ditolak.",
      data: serialize(updated),
    });
  } catch (err) {
    console.error("[PENGAJUAN IZIN] PATCH /:id/review error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

module.exports = router;
