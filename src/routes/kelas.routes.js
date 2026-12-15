const express = require("express");
const multer = require("multer");
const { body, param, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate } = require("../middleware/auth");
const {
  VALID_HARI,
  parseCsvString,
  parseExcelBuffer,
  checkScheduleConflict,
} = require("../lib/scheduleValidator");
const { getPengaturanKuota } = require("../lib/pengaturanKuota");
const { getActiveGeofence } = require("../lib/geofence");
const { GRADES, resolveGrade } = require("../lib/nilai");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // max 10MB
});

const router = express.Router();

// Semua route manajemen kelas membutuhkan autentikasi Dosen/Admin
router.use(authenticate);

// ─── Helper: Cek Otoritas Akses Kelas ──────────────────────────────────────────
async function checkKelasAccess(kelasId, user) {
  const kelas = await prisma.kelas.findUnique({
    where: { id: kelasId },
    include: { dosen: { select: { id: true, username: true, email: true } } },
  });

  if (!kelas) {
    return { error: { status: 404, message: "Kelas tidak ditemukan." } };
  }

  // Jika bukan ADMIN dan bukan Dosen pengampu kelas tersebut
  if (user.role !== "ADMIN" && kelas.dosenId !== user.id) {
    return {
      error: {
        status: 403,
        message: "Anda tidak memiliki hak akses untuk mengelola kelas ini.",
      },
    };
  }

  return { kelas };
}

// ─── GET /api/kelas ───────────────────────────────────────────────────────────
// Mengambil semua kelas milik dosen yang login (atau semua jika ADMIN)
router.get("/", async (req, res) => {
  try {
    const where = {};
    if (req.user.role !== "ADMIN") {
      where.dosenId = req.user.id;
    } else if (req.query.dosenId) {
      where.dosenId = req.query.dosenId;
    }

    const classes = await prisma.kelas.findMany({
      where,
      include: {
        dosen: { select: { id: true, username: true, email: true } },
        mataKuliah: {
          select: { id: true, kode: true, nama: true, sks: true, jurusan: true, semester: true },
        },
        jadwals: true,
        _count: {
          select: {
            mahasiswas: true,
            attendances: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return res.json({
      success: true,
      data: classes.map((k) => ({
        id: k.id,
        kode: k.kode,
        nama: k.nama,
        deskripsi: k.deskripsi,
        dosen: k.dosen,
        mataKuliah: k.mataKuliah,
        jadwals: k.jadwals,
        totalMahasiswa: k._count.mahasiswas,
        totalPresensi: k._count.attendances,
        createdAt: k.createdAt,
      })),
    });
  } catch (err) {
    console.error("[KELAS] GET / error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat daftar kelas: " + err.message });
  }
});

// ─── GET /api/kelas/:id ───────────────────────────────────────────────────────
// Detail kelas lengkap: jadwal, mahasiswa terdaftar, statistik & absensi terkini
router.get("/:id", async (req, res) => {
  const { id } = req.params;

  try {
    const { error, kelas } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const detailKelas = await prisma.kelas.findUnique({
      where: { id },
      include: {
        dosen: { select: { id: true, username: true, email: true } },
        mataKuliah: true,
        jadwals: {
          orderBy: { hari: "asc" },
        },
        mahasiswas: {
          include: {
            mahasiswa: {
              select: {
                id: true,
                nim: true,
                name: true,
                email: true,
                jurusan: true,
                semester: true,
              },
            },
          },
          orderBy: { mahasiswa: { name: "asc" } },
        },
        _count: {
          select: { attendances: true },
        },
      },
    });

    if (!detailKelas) {
      return res.status(404).json({ success: false, message: "Kelas tidak ditemukan." });
    }

    // 1. Ambil sesi absensi terkini di kelas ini
    const latestAttSession = await prisma.attendance.findFirst({
      where: { kelasId: id },
      orderBy: [
        { date: "desc" },
        { createdAt: "desc" },
      ],
      select: { date: true, pertemuanKe: true },
    });

    let latestAttendance = null;

    if (latestAttSession) {
      const sessionDateStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(latestAttSession.date);
      const sessionRecords = await prisma.attendance.findMany({
        where: {
          kelasId: id,
          ...(latestAttSession.pertemuanKe !== null && latestAttSession.pertemuanKe !== undefined
            ? { pertemuanKe: latestAttSession.pertemuanKe }
            : { date: latestAttSession.date }),
        },
        select: {
          id: true,
          mahasiswaId: true,
          status: true,
          checkIn: true,
          notes: true,
          isLocationValid: true,
          pertemuanKe: true,
          hasPhoto: true,
        },
      });

      const attMap = new Map();
      sessionRecords.forEach((att) => {
        attMap.set(att.mahasiswaId, att);
      });

      const records = detailKelas.mahasiswas.map((km) => {
        const att = attMap.get(km.mahasiswa.id);
        return {
          id: km.mahasiswa.id,
          mahasiswaId: km.mahasiswa.id,
          nim: km.mahasiswa.nim,
          name: km.mahasiswa.name,
          jurusan: km.mahasiswa.jurusan,
          semester: km.mahasiswa.semester,
          attendanceId: att ? att.id : null,
          status: att ? att.status : "NOT_RECORDED",
          checkIn: att ? att.checkIn : null,
          photo: att ? att.photo : null,
          notes: att ? att.notes : null,
          hasPhoto: Boolean(att?.hasPhoto),
          isLocationValid: att ? att.isLocationValid : false,
          pertemuanKe: att?.pertemuanKe ?? latestAttSession.pertemuanKe ?? 1,
        };
      });

      latestAttendance = {
        date: sessionDateStr,
        pertemuanKe: latestAttSession.pertemuanKe ?? 1,
        stats: {
          total: records.length,
          present: records.filter((r) => r.status === "PRESENT").length,
          late: records.filter((r) => r.status === "LATE").length,
          absent: records.filter((r) => r.status === "ABSENT").length,
          izin: records.filter((r) => r.status === "IZIN").length,
          sakit: records.filter((r) => r.status === "SAKIT").length,
          notRecorded: records.filter((r) => r.status === "NOT_RECORDED").length,
        },
        records,
      };
    }

    // 2. Hitung statistik kehadiran per mahasiswa di kelas ini
    const studentAttCounts = await prisma.attendance.groupBy({
      by: ["mahasiswaId", "status"],
      where: { kelasId: id },
      _count: { _all: true },
    });

    const countMap = new Map();
    studentAttCounts.forEach((c) => {
      if (!countMap.has(c.mahasiswaId)) {
        countMap.set(c.mahasiswaId, { present: 0, late: 0, absent: 0, izin: 0, sakit: 0, total: 0 });
      }
      const entry = countMap.get(c.mahasiswaId);
      const cnt = c._count._all;
      if (c.status === "PRESENT") entry.present += cnt;
      else if (c.status === "LATE") entry.late += cnt;
      else if (c.status === "ABSENT") entry.absent += cnt;
      else if (c.status === "IZIN") entry.izin += cnt;
      else if (c.status === "SAKIT") entry.sakit += cnt;
      entry.total += cnt;
    });

    const enrichedMahasiswas = detailKelas.mahasiswas.map((km) => {
      const stStats = countMap.get(km.mahasiswa.id) || { present: 0, late: 0, absent: 0, izin: 0, sakit: 0, total: 0 };
      const latestStatus = latestAttendance?.records?.find((r) => r.mahasiswaId === km.mahasiswa.id)?.status || "NOT_RECORDED";
      return {
        ...km.mahasiswa,
        enrolledAt: km.enrolledAt,
        attendanceStats: stStats,
        hadirCount: stStats.present + stStats.late,
        latestStatus,
      };
    });

    return res.json({
      success: true,
      data: {
        id: detailKelas.id,
        kode: detailKelas.kode,
        nama: detailKelas.nama,
        deskripsi: detailKelas.deskripsi,
        dosen: detailKelas.dosen,
        jadwal: detailKelas.jadwals,
        jadwals: detailKelas.jadwals,
        totalMahasiswa: detailKelas.mahasiswas.length,
        totalPresensi: detailKelas._count.attendances,
        mahasiswa: enrichedMahasiswas,
        mahasiswaList: enrichedMahasiswas,
        latestAttendance,
        createdAt: detailKelas.createdAt,
      },
    });
  } catch (err) {
    console.error("[KELAS] GET /:id error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat detail kelas: " + err.message });
  }
});

// ─── POST /api/kelas/import-csv & /api/kelas/import-file ─────────────────────
// Dosen mengimpor file Excel (.xlsx / .xls) atau CSV yang berisi kelas, jadwal perkuliahan, dan mahasiswa
// Menerima file upload (multipart/form-data: field 'file') ATAU JSON ({ csv: '...' } / { rows: [...] })
router.post(["/import-csv", "/import-file"], upload.single("file"), async (req, res) => {
  // Hanya role DOSEN atau ADMIN yang dapat mengimpor kelas
  if (req.user.role === "MAHASISWA") {
    return res.status(403).json({
      success: false,
      message: "Akses ditolak. Hanya Dosen atau Admin yang dapat mengimpor kelas.",
    });
  }

  let rawRows = [];

  // 1. Ekstrak baris data dari file upload (Excel / CSV) atau JSON body
  if (req.file) {
    const originalName = (req.file.originalname || "").toLowerCase();
    const isExcel =
      originalName.endsWith(".xlsx") ||
      originalName.endsWith(".xls") ||
      req.file.mimetype.includes("sheet") ||
      req.file.mimetype.includes("excel");

    if (isExcel) {
      rawRows = parseExcelBuffer(req.file.buffer);
    } else {
      rawRows = parseCsvString(req.file.buffer.toString("utf-8"));
    }
  } else if (typeof req.body?.csv === "string") {
    rawRows = parseCsvString(req.body.csv);
  } else if (Array.isArray(req.body?.rows)) {
    rawRows = req.body.rows;
  } else if (Array.isArray(req.body)) {
    rawRows = req.body;
  }

  if (!rawRows || rawRows.length === 0) {
    return res.status(400).json({
      success: false,
      message:
        "Data kosong atau format tidak dikenali. Unggah file .xlsx / .csv dengan field 'file' atau kirim JSON { rows: [...] }.",
    });
  }

  const targetDosenId =
    req.user.role === "ADMIN" && req.body.dosenId ? req.body.dosenId : req.user.id;

  try {
    // 1. Kelompokkan baris berdasarkan kode_kelas
    const classGroups = new Map();

    for (const row of rawRows) {
      const kodeKelas = String(
        row.kode_kelas || row.kode || row.kodekelas || row.class_code || ""
      ).trim();
      if (!kodeKelas) continue;

      if (!classGroups.has(kodeKelas)) {
        classGroups.set(kodeKelas, {
          kode: kodeKelas,
          nama: String(
            row.nama_kelas ||
              row.nama ||
              row.matakuliah ||
              row.mata_kuliah ||
              row.namakelas ||
              row.class_name ||
              kodeKelas
          ).trim(),
          deskripsi: row.deskripsi ? String(row.deskripsi).trim() : null,
          jadwals: [],
          students: [],
        });
      }

      const group = classGroups.get(kodeKelas);

      // Ekstrak info jadwal
      const hari = String(row.hari || row.day || "").trim();
      const jamMulai = String(
        row.jam_mulai || row.jammulai || row.jam_masuk || row.start_time || ""
      ).trim();
      const jamSelesai = String(
        row.jam_selesai || row.jamselesai || row.jam_keluar || row.end_time || ""
      ).trim();
      const ruangan = String(row.ruangan || row.ruang || row.room || "").trim();

      if (hari && jamMulai && jamSelesai) {
        const isDupSchedule = group.jadwals.some(
          (j) =>
            j.hari.toUpperCase() === hari.toUpperCase() &&
            j.jamMulai === jamMulai &&
            j.jamSelesai === jamSelesai &&
            j.ruangan === ruangan
        );
        if (!isDupSchedule) {
          group.jadwals.push({ hari, jamMulai, jamSelesai, ruangan });
        }
      }

      // Ekstrak info mahasiswa
      const nim = String(row.nim || row.student_id || "").trim();
      const studentName = String(
        row.nama_mahasiswa ||
          row.nama_mhs ||
          row.namamahasiswa ||
          row.name ||
          row.nama ||
          ""
      ).trim();
      // Email sengaja diabaikan: email pribadi hanya diisi mahasiswa saat aktivasi,
      // supaya dosen/importir tidak bisa mem-pre-fill lalu mengklaim email orang lain.
      const jurusan = String(row.jurusan || row.prodi || "").trim();
      const semester = parseInt(row.semester) || 1;

      if (nim) {
        const isDupStudent = group.students.some((s) => s.nim === nim);
        if (!isDupStudent) {
          group.students.push({ nim, name: studentName, jurusan, semester });
        }
      }
    }

    if (classGroups.size === 0) {
      return res.status(400).json({
        success: false,
        message:
          "Tidak ditemukan data kelas yang valid pada CSV. Pastikan terdapat kolom 'kode_kelas'.",
      });
    }

    const summary = {
      totalRows: rawRows.length,
      classesProcessed: classGroups.size,
      classesCreated: 0,
      classesUpdated: 0,
      schedulesCreated: 0,
      studentsCreated: 0,
      studentsUpdated: 0,
      studentsEnrolled: 0,
      alreadyEnrolled: 0,
      errors: [],
    };

    // 2. Proses tiap grup kelas
    for (const [kodeKelas, group] of classGroups.entries()) {
      let kelas = await prisma.kelas.findUnique({
        where: { kode: kodeKelas },
      });

      if (kelas) {
        // Cek kepemilikan kelas jika bukan admin
        if (req.user.role !== "ADMIN" && kelas.dosenId !== targetDosenId) {
          summary.errors.push({
            kode: kodeKelas,
            reason: `Kelas dengan kode '${kodeKelas}' sudah ada dan diampu oleh dosen lain.`,
            type: "FORBIDDEN_CLASS",
          });
          continue;
        }

        // Update nama/deskripsi kelas jika ada perubahan
        kelas = await prisma.kelas.update({
          where: { id: kelas.id },
          data: {
            nama: group.nama || kelas.nama,
            ...(group.deskripsi ? { deskripsi: group.deskripsi } : {}),
          },
        });
        summary.classesUpdated++;
      } else {
        // Buat kelas baru untuk dosen pengunggah
        kelas = await prisma.kelas.create({
          data: {
            kode: kodeKelas,
            nama: group.nama,
            deskripsi: group.deskripsi,
            dosenId: targetDosenId,
          },
        });
        summary.classesCreated++;
      }

      // 3. Proses Jadwal Kelas dengan Validasi Bentrok (Anti-Nabrak)
      for (const j of group.jadwals) {
        const conflictCheck = await checkScheduleConflict(prisma, {
          dosenId: targetDosenId,
          hari: j.hari,
          jamMulai: j.jamMulai,
          jamSelesai: j.jamSelesai,
          ruangan: j.ruangan,
          excludeKelasId: kelas.id,
        });

        if (conflictCheck.hasConflict) {
          summary.errors.push({
            kode: kodeKelas,
            jadwal: `${j.hari} ${j.jamMulai}-${j.jamSelesai} (${j.ruangan || "Tanpa Ruang"})`,
            reason: conflictCheck.reason,
            type: conflictCheck.type,
          });
          continue;
        }

        // Cek apakah jadwal yang sama persis sudah ada di kelas ini
        const existingJadwal = await prisma.jadwalKelas.findFirst({
          where: {
            kelasId: kelas.id,
            hari: conflictCheck.normalizedHari,
            jamMulai: conflictCheck.normalizedJamMulai,
            jamSelesai: conflictCheck.normalizedJamSelesai,
          },
        });

        if (!existingJadwal) {
          await prisma.jadwalKelas.create({
            data: {
              kelasId: kelas.id,
              hari: conflictCheck.normalizedHari,
              jamMulai: conflictCheck.normalizedJamMulai,
              jamSelesai: conflictCheck.normalizedJamSelesai,
              ruangan: conflictCheck.normalizedRuangan,
            },
          });
          summary.schedulesCreated++;
        }
      }

      // 4. Proses Daftar Mahasiswa & Enrollment ke Kelas
      for (const s of group.students) {
        try {
          let mhs = await prisma.mahasiswa.findUnique({
            where: { nim: s.nim },
          });

          // Email & password tidak pernah ditulis dari import: keduanya hanya
          // boleh diisi mahasiswa sendiri lewat alur aktivasi (NIM + nama).
          if (!mhs) {
            mhs = await prisma.mahasiswa.create({
              data: {
                nim: s.nim,
                name: s.name || `Mahasiswa ${s.nim}`,
                email: null,
                jurusan: s.jurusan || "Umum",
                semester: s.semester || 1,
                password: "",
              },
            });
            summary.studentsCreated++;
          } else {
            await prisma.mahasiswa.update({
              where: { nim: s.nim },
              data: {
                ...(s.name ? { name: s.name } : {}),
                ...(s.jurusan ? { jurusan: s.jurusan } : {}),
                ...(s.semester ? { semester: s.semester } : {}),
              },
            });
            summary.studentsUpdated++;
          }

          // Daftarkan ke kelas_mahasiswa
          const enrollment = await prisma.kelasMahasiswa.findUnique({
            where: {
              kelasId_mahasiswaId: {
                kelasId: kelas.id,
                mahasiswaId: mhs.id,
              },
            },
          });

          if (!enrollment) {
            await prisma.kelasMahasiswa.create({
              data: {
                kelasId: kelas.id,
                mahasiswaId: mhs.id,
              },
            });
            summary.studentsEnrolled++;
          } else {
            summary.alreadyEnrolled++;
          }
        } catch (studentErr) {
          summary.errors.push({
            kode: kodeKelas,
            nim: s.nim,
            reason: "Gagal memproses mahasiswa: " + studentErr.message,
          });
        }
      }
    }

    return res.json({
      success: true,
      message: `Import file berhasil. ${summary.classesCreated} kelas dibuat, ${summary.classesUpdated} kelas diperbarui, ${summary.schedulesCreated} jadwal ditambahkan, ${summary.studentsEnrolled} mahasiswa didaftarkan.`,
      data: summary,
    });
  } catch (err) {
    console.error("[KELAS] POST /import-csv error:", err);
    return res.status(500).json({
      success: false,
      message: "Gagal memproses file CSV: " + err.message,
    });
  }
});

// ─── POST /api/kelas ──────────────────────────────────────────────────────────
// Dosen membuat kelas baru
router.post(
  "/",
  [
    body("kode").trim().notEmpty().withMessage("Kode kelas wajib diisi"),
    body("nama").optional({ values: "falsy" }).trim(),
    body("mataKuliahId").optional({ values: "falsy" }).trim(),
    body("deskripsi").optional().trim(),
    body("jadwals").optional().isArray().withMessage("Jadwals harus berupa array"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { kode, nama, deskripsi, jadwals, dosenId, mataKuliahId } = req.body;
    const targetDosenId = req.user.role === "ADMIN" && dosenId ? dosenId : req.user.id;

    try {
      // Mata kuliah opsional: kelas lama tetap boleh berdiri sendiri.
      let matkul = null;
      if (mataKuliahId) {
        matkul = await prisma.mataKuliah.findUnique({ where: { id: mataKuliahId } });
        if (!matkul) {
          return res.status(404).json({ success: false, message: "Mata kuliah tidak ditemukan." });
        }
      }

      const namaKelas = String(nama || "").trim() || matkul?.nama || "";
      if (!namaKelas) {
        return res.status(400).json({
          success: false,
          message: "Nama kelas atau mata kuliah wajib diisi.",
        });
      }

      // Cek apakah kode sudah dipakai
      const existing = await prisma.kelas.findUnique({ where: { kode } });
      if (existing) {
        return res.status(400).json({
          success: false,
          message: `Kode kelas '${kode}' sudah digunakan. Gunakan kode lain.`,
        });
      }

      // Buat kelas beserta jadwal (jika ada) dalam transaksi
      const newClass = await prisma.$transaction(async (tx) => {
        const created = await tx.kelas.create({
          data: {
            kode,
            nama: namaKelas,
            deskripsi: deskripsi || null,
            dosenId: targetDosenId,
            mataKuliahId: matkul ? matkul.id : null,
          },
        });

        if (Array.isArray(jadwals) && jadwals.length > 0) {
          const jadwalData = jadwals.map((j) => ({
            kelasId: created.id,
            hari: j.hari,
            jamMulai: j.jamMulai,
            jamSelesai: j.jamSelesai,
            ruangan: j.ruangan || null,
          }));

          await tx.jadwalKelas.createMany({
            data: jadwalData,
          });
        }

        return tx.kelas.findUnique({
          where: { id: created.id },
          include: {
            jadwals: true,
            mataKuliah: true,
            dosen: { select: { id: true, username: true, email: true } },
          },
        });
      });

      return res.status(201).json({
        success: true,
        message: "Kelas berhasil dibuat!",
        data: newClass,
      });
    } catch (err) {
      console.error("[KELAS] POST / error:", err);
      return res.status(500).json({ success: false, message: "Gagal membuat kelas: " + err.message });
    }
  }
);

// ─── PUT /api/kelas/:id ───────────────────────────────────────────────────────
// Dosen mengubah informasi kelas
router.put(
  "/:id",
  [
    body("kode").optional().trim().notEmpty().withMessage("Kode kelas tidak boleh kosong"),
    body("nama").optional().trim().notEmpty().withMessage("Nama kelas tidak boleh kosong"),
    body("mataKuliahId").optional({ nullable: true }).trim(),
    body("deskripsi").optional().trim(),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { id } = req.params;
    const { kode, nama, deskripsi, mataKuliahId } = req.body;

    try {
      const { error } = await checkKelasAccess(id, req.user);
      if (error) return res.status(error.status).json({ success: false, message: error.message });

      // Cek kode unik jika diubah
      if (kode) {
        const existingKode = await prisma.kelas.findFirst({
          where: { kode, NOT: { id } },
        });
        if (existingKode) {
          return res.status(400).json({
            success: false,
            message: `Kode kelas '${kode}' sudah dipakai kelas lain.`,
          });
        }
      }

      // undefined = tidak diubah, null/"" = lepaskan relasi mata kuliah.
      let nextMataKuliahId;
      if (mataKuliahId !== undefined) {
        if (!mataKuliahId) {
          nextMataKuliahId = null;
        } else {
          const matkul = await prisma.mataKuliah.findUnique({ where: { id: mataKuliahId } });
          if (!matkul) {
            return res.status(404).json({ success: false, message: "Mata kuliah tidak ditemukan." });
          }
          nextMataKuliahId = matkul.id;
        }
      }

      const updated = await prisma.kelas.update({
        where: { id },
        data: {
          ...(kode ? { kode } : {}),
          ...(nama ? { nama } : {}),
          ...(deskripsi !== undefined ? { deskripsi } : {}),
          ...(nextMataKuliahId !== undefined ? { mataKuliahId: nextMataKuliahId } : {}),
        },
        include: {
          jadwals: true,
          mataKuliah: true,
          dosen: { select: { id: true, username: true, email: true } },
        },
      });

      return res.json({
        success: true,
        message: "Informasi kelas berhasil diperbarui.",
        data: updated,
      });
    } catch (err) {
      console.error("[KELAS] PUT /:id error:", err);
      return res.status(500).json({ success: false, message: "Gagal memperbarui kelas: " + err.message });
    }
  }
);

// ─── DELETE /api/kelas/:id ────────────────────────────────────────────────────
// Dosen menghapus kelas miliknya
router.delete("/:id", async (req, res) => {
  const { id } = req.params;

  try {
    const { error } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    await prisma.kelas.delete({
      where: { id },
    });

    return res.json({
      success: true,
      message: "Kelas beserta jadwal dan daftar anggotanya berhasil dihapus.",
    });
  } catch (err) {
    console.error("[KELAS] DELETE /:id error:", err);
    return res.status(500).json({ success: false, message: "Gagal menghapus kelas: " + err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// MANAJEMEN JADWAL KELAS
// ═══════════════════════════════════════════════════════════════════════════════

const validHari = ["SENIN", "SELASA", "RABU", "KAMIS", "JUMAT", "SABTU", "MINGGU"];

// ─── POST /api/kelas/:id/jadwal ───────────────────────────────────────────────
// Menambahkan jadwal ke kelas
router.post(
  "/:id/jadwal",
  [
    body("hari").isIn(validHari).withMessage(`Hari harus salah satu dari: ${validHari.join(", ")}`),
    body("jamMulai").matches(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/).withMessage("Format jamMulai harus HH:mm (contoh 08:00)"),
    body("jamSelesai").matches(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/).withMessage("Format jamSelesai harus HH:mm (contoh 10:30)"),
    body("ruangan").optional().trim(),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { id } = req.params;
    const { hari, jamMulai, jamSelesai, ruangan } = req.body;

    try {
      const { error, kelas } = await checkKelasAccess(id, req.user);
      if (error) return res.status(error.status).json({ success: false, message: error.message });

      // Validasi bentrok jadwal (Dosen & Ruangan)
      const conflictCheck = await checkScheduleConflict(prisma, {
        dosenId: kelas.dosenId,
        hari,
        jamMulai,
        jamSelesai,
        ruangan,
        excludeKelasId: id,
      });

      if (conflictCheck.hasConflict) {
        return res.status(409).json({
          success: false,
          message: conflictCheck.reason,
          type: conflictCheck.type,
        });
      }

      const newJadwal = await prisma.jadwalKelas.create({
        data: {
          kelasId: id,
          hari: conflictCheck.normalizedHari,
          jamMulai: conflictCheck.normalizedJamMulai,
          jamSelesai: conflictCheck.normalizedJamSelesai,
          ruangan: conflictCheck.normalizedRuangan,
        },
      });

      return res.status(201).json({
        success: true,
        message: "Jadwal kelas berhasil ditambahkan.",
        data: newJadwal,
      });
    } catch (err) {
      console.error("[KELAS] POST /:id/jadwal error:", err);
      return res.status(500).json({ success: false, message: "Gagal menambahkan jadwal: " + err.message });
    }
  }
);

// ─── DELETE /api/kelas/:id/jadwal/:jadwalId ───────────────────────────────────
// Menghapus jadwal dari kelas
router.delete("/:id/jadwal/:jadwalId", async (req, res) => {
  const { id, jadwalId } = req.params;

  try {
    const { error } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const jadwal = await prisma.jadwalKelas.findFirst({
      where: { id: jadwalId, kelasId: id },
    });

    if (!jadwal) {
      return res.status(404).json({ success: false, message: "Jadwal kelas tidak ditemukan." });
    }

    await prisma.jadwalKelas.delete({
      where: { id: jadwalId },
    });

    return res.json({
      success: true,
      message: "Jadwal perkuliahan berhasil dihapus.",
    });
  } catch (err) {
    console.error("[KELAS] DELETE /:id/jadwal/:jadwalId error:", err);
    return res.status(500).json({ success: false, message: "Gagal menghapus jadwal: " + err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// MANAJEMEN MAHASISWA DI KELAS (ENROLLMENT: TAMBAH & HAPUS MAHASISWA)
// ═══════════════════════════════════════════════════════════════════════════════

// ─── GET /api/kelas/:id/mahasiswa ─────────────────────────────────────────────
// Mengambil daftar mahasiswa di kelas ini
router.get("/:id/mahasiswa", async (req, res) => {
  const { id } = req.params;

  try {
    const { error } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const members = await prisma.kelasMahasiswa.findMany({
      where: { kelasId: id },
      include: {
        mahasiswa: {
          select: {
            id: true,
            nim: true,
            name: true,
            email: true,
            jurusan: true,
            semester: true,
          },
        },
      },
      orderBy: { mahasiswa: { name: "asc" } },
    });

    return res.json({
      success: true,
      total: members.length,
      data: members.map((m) => ({
        ...m.mahasiswa,
        enrolledAt: m.enrolledAt,
      })),
    });
  } catch (err) {
    console.error("[KELAS] GET /:id/mahasiswa error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat mahasiswa kelas: " + err.message });
  }
});

// ─── POST /api/kelas/:id/mahasiswa ────────────────────────────────────────────
// Menambahkan 1 mahasiswa ke kelas (bisa via mahasiswaId atau nim)
router.post(
  "/:id/mahasiswa",
  [
    body().custom((val) => {
      if (!val.mahasiswaId && !val.nim) {
        throw new Error("Wajib menyertakan 'nim' atau 'mahasiswaId'");
      }
      return true;
    }),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { id } = req.params;
    const { mahasiswaId, nim } = req.body;

    try {
      const { error, kelas } = await checkKelasAccess(id, req.user);
      if (error) return res.status(error.status).json({ success: false, message: error.message });

      // Cari data mahasiswa di master
      const targetMhs = await prisma.mahasiswa.findFirst({
        where: mahasiswaId ? { id: mahasiswaId } : { nim: String(nim).trim() },
      });

      if (!targetMhs) {
        return res.status(404).json({
          success: false,
          message: `Mahasiswa dengan ${mahasiswaId ? 'ID ' + mahasiswaId : 'NIM ' + nim} tidak ditemukan di database.`,
        });
      }

      // Cek apakah sudah terdaftar di kelas
      const alreadyEnrolled = await prisma.kelasMahasiswa.findUnique({
        where: {
          kelasId_mahasiswaId: {
            kelasId: id,
            mahasiswaId: targetMhs.id,
          },
        },
      });

      if (alreadyEnrolled) {
        return res.status(400).json({
          success: false,
          message: `Mahasiswa ${targetMhs.name} (${targetMhs.nim}) sudah terdaftar di kelas ${kelas.nama}.`,
        });
      }

      const enrolled = await prisma.kelasMahasiswa.create({
        data: {
          kelasId: id,
          mahasiswaId: targetMhs.id,
        },
        include: {
          mahasiswa: {
            select: {
              id: true,
              nim: true,
              name: true,
              email: true,
              jurusan: true,
              semester: true,
            },
          },
        },
      });

      return res.status(201).json({
        success: true,
        message: `Mahasiswa ${targetMhs.name} (${targetMhs.nim}) berhasil ditambahkan ke kelas!`,
        data: {
          ...enrolled.mahasiswa,
          enrolledAt: enrolled.enrolledAt,
        },
      });
    } catch (err) {
      console.error("[KELAS] POST /:id/mahasiswa error:", err);
      return res.status(500).json({ success: false, message: "Gagal menambahkan mahasiswa: " + err.message });
    }
  }
);

// ─── POST /api/kelas/:id/mahasiswa/bulk ───────────────────────────────────────
// Menambahkan beberapa mahasiswa sekaligus berdasarkan array NIM
router.post(
  "/:id/mahasiswa/bulk",
  [
    body("nims").isArray({ min: 1 }).withMessage("Parameter 'nims' harus berupa array NIM mahasiswa minimal 1"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { id } = req.params;
    const { nims } = req.body;

    try {
      const { error, kelas } = await checkKelasAccess(id, req.user);
      if (error) return res.status(error.status).json({ success: false, message: error.message });

      const cleanNims = [...new Set(nims.map((n) => String(n).trim()))];

      // Cari semua mahasiswa dengan NIM tersebut
      const foundMahasiswas = await prisma.mahasiswa.findMany({
        where: { nim: { in: cleanNims } },
        select: { id: true, nim: true, name: true },
      });

      const foundNimSet = new Set(foundMahasiswas.map((m) => m.nim));
      const notFoundNims = cleanNims.filter((n) => !foundNimSet.has(n));

      // Cek yang sudah terdaftar
      const existingEnrolled = await prisma.kelasMahasiswa.findMany({
        where: {
          kelasId: id,
          mahasiswaId: { in: foundMahasiswas.map((m) => m.id) },
        },
        select: { mahasiswaId: true },
      });
      const enrolledSet = new Set(existingEnrolled.map((e) => e.mahasiswaId));

      const toAdd = foundMahasiswas.filter((m) => !enrolledSet.has(m.id));
      const alreadyEnrolledMhs = foundMahasiswas.filter((m) => enrolledSet.has(m.id));

      if (toAdd.length > 0) {
        await prisma.kelasMahasiswa.createMany({
          data: toAdd.map((m) => ({
            kelasId: id,
            mahasiswaId: m.id,
          })),
        });
      }

      return res.status(201).json({
        success: true,
        message: `Berhasil menambahkan ${toAdd.length} mahasiswa ke kelas ${kelas.nama}.`,
        summary: {
          totalAdded: toAdd.length,
          added: toAdd.map((m) => ({ nim: m.nim, name: m.name })),
          alreadyEnrolled: alreadyEnrolledMhs.map((m) => ({ nim: m.nim, name: m.name })),
          notFound: notFoundNims,
        },
      });
    } catch (err) {
      console.error("[KELAS] POST /:id/mahasiswa/bulk error:", err);
      return res.status(500).json({ success: false, message: "Gagal menambahkan mahasiswa massal: " + err.message });
    }
  }
);

// ─── POST /api/kelas/:id/mahasiswa/import-csv ─────────────────────────────────
// Import mahasiswa dari CSV, upsert ke database master, lalu daftarkan ke kelas
// Body: { students: [{ nim, name, email?, jurusan, semester }] }
router.post("/:id/mahasiswa/import-csv", async (req, res) => {
  const { id } = req.params;
  const { students } = req.body;

  if (!Array.isArray(students) || students.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Data students harus berupa array dan tidak boleh kosong.",
    });
  }

  try {
    const { error, kelas } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const summary = { imported: 0, updated: 0, enrolled: 0, alreadyEnrolled: 0, errors: [] };

    for (const s of students) {
      const nim = String(s.nim || "").trim();
      const name = String(s.name || s.nama || "").trim();
      const jurusan = String(s.jurusan || "").trim();
      const semester = parseInt(s.semester) || 1;

      if (!nim || !name || !jurusan) {
        summary.errors.push({ nim, reason: "NIM, Nama, dan Jurusan wajib diisi." });
        continue;
      }

      let mahasiswaId;

      try {
        // Upsert ke tabel master mahasiswas. Email & password tidak disentuh:
        // keduanya hanya diisi mahasiswa sendiri lewat alur aktivasi.
        const existing = await prisma.mahasiswa.findUnique({ where: { nim } });

        if (existing) {
          await prisma.mahasiswa.update({
            where: { nim },
            data: {
              name,
              jurusan,
              semester,
            },
          });
          mahasiswaId = existing.id;
          summary.updated++;
        } else {
          const created = await prisma.mahasiswa.create({
            data: { nim, name, email: null, jurusan, semester, password: "" },
          });
          mahasiswaId = created.id;
          summary.imported++;
        }

        // Daftarkan ke kelas jika belum terdaftar
        const alreadyIn = await prisma.kelasMahasiswa.findUnique({
          where: { kelasId_mahasiswaId: { kelasId: id, mahasiswaId } },
        });

        if (alreadyIn) {
          summary.alreadyEnrolled++;
        } else {
          await prisma.kelasMahasiswa.create({
            data: { kelasId: id, mahasiswaId },
          });
          summary.enrolled++;
        }
      } catch (rowErr) {
        summary.errors.push({ nim, reason: rowErr.message });
      }
    }

    return res.status(201).json({
      success: true,
      message: `Import ke kelas ${kelas.nama} selesai. ${summary.enrolled} baru terdaftar, ${summary.alreadyEnrolled} sudah ada.`,
      data: summary,
    });
  } catch (err) {
    console.error("[KELAS] POST /:id/mahasiswa/import-csv error:", err);
    return res.status(500).json({ success: false, message: "Gagal import CSV: " + err.message });
  }
});

// ─── DELETE /api/kelas/:id/mahasiswa/:mahasiswaId ─────────────────────────────
// Dosen mengeluarkan / menghapus mahasiswa dari kelas ini
router.delete("/:id/mahasiswa/:mahasiswaId", async (req, res) => {
  const { id, mahasiswaId } = req.params;

  try {
    const { error, kelas } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    let enrollment = await prisma.kelasMahasiswa.findUnique({
      where: {
        kelasId_mahasiswaId: {
          kelasId: id,
          mahasiswaId,
        },
      },
      include: {
        mahasiswa: { select: { nim: true, name: true } },
      },
    });

    if (!enrollment) {
      const mhsByNim = await prisma.mahasiswa.findUnique({ where: { nim: mahasiswaId } });
      if (mhsByNim) {
        enrollment = await prisma.kelasMahasiswa.findUnique({
          where: {
            kelasId_mahasiswaId: {
              kelasId: id,
              mahasiswaId: mhsByNim.id,
            },
          },
          include: {
            mahasiswa: { select: { nim: true, name: true } },
          },
        });
      }
    }

    if (!enrollment) {
      return res.status(404).json({
        success: false,
        message: "Mahasiswa tidak terdaftar di kelas ini.",
      });
    }

    await prisma.kelasMahasiswa.delete({
      where: {
        kelasId_mahasiswaId: {
          kelasId: id,
          mahasiswaId,
        },
      },
    });

    return res.json({
      success: true,
      message: `Mahasiswa ${enrollment.mahasiswa.name} (${enrollment.mahasiswa.nim}) berhasil dikeluarkan dari kelas ${kelas.nama}.`,
    });
  } catch (err) {
    console.error("[KELAS] DELETE /:id/mahasiswa/:mahasiswaId error:", err);
    return res.status(500).json({ success: false, message: "Gagal mengeluarkan mahasiswa: " + err.message });
  }
});


// ─── GET /api/kelas/:id/nilai ────────────────────────────────────────────────
// Daftar nilai huruf seluruh mahasiswa terdaftar pada kelas ini.
// Hanya dosen pengampu/admin yang boleh melihat (lewat checkKelasAccess).
router.get("/:id/nilai", async (req, res) => {
  const { id } = req.params;

  try {
    const { error } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const [members, nilaiRows] = await Promise.all([
      prisma.kelasMahasiswa.findMany({
        where: { kelasId: id },
        include: { mahasiswa: { select: { id: true, nim: true, name: true } } },
        orderBy: { mahasiswa: { name: "asc" } },
      }),
      prisma.nilaiAkademik.findMany({ where: { kelasId: id } }),
    ]);

    const nilaiByMahasiswa = new Map(nilaiRows.map((row) => [row.mahasiswaId, row]));

    return res.json({
      success: true,
      data: members.map((m) => {
        const row = nilaiByMahasiswa.get(m.mahasiswa.id);
        return {
          mahasiswaId: m.mahasiswa.id,
          nim: m.mahasiswa.nim,
          name: m.mahasiswa.name,
          nilai: row ? row.nilai : null,
          catatan: row ? row.catatan : null,
          updatedAt: row ? row.updatedAt : null,
        };
      }),
      skala: GRADES,
    });
  } catch (err) {
    console.error("[KELAS] GET /:id/nilai error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat nilai: " + err.message });
  }
});

// ─── POST /api/kelas/:id/nilai ───────────────────────────────────────────────
// Simpan/perbarui nilai huruf. Body: { records: [{ mahasiswaId|nim, nilai, catatan? }] }
// `nilai: null` atau "" menghapus nilai yang sudah ada.
router.post("/:id/nilai", async (req, res) => {
  const { id } = req.params;
  const records = Array.isArray(req.body?.records) ? req.body.records : [];

  if (records.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Data nilai kosong. Kirim 'records' berisi minimal satu mahasiswa.",
    });
  }

  try {
    const { error, kelas } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const members = await prisma.kelasMahasiswa.findMany({
      where: { kelasId: id },
      include: { mahasiswa: { select: { id: true, nim: true } } },
    });
    const idByMahasiswa = new Set(members.map((m) => m.mahasiswa.id));
    const idByNim = new Map(members.map((m) => [m.mahasiswa.nim, m.mahasiswa.id]));

    const saved = [];
    const skipped = [];

    for (const record of records) {
      const mahasiswaId =
        (record?.mahasiswaId && String(record.mahasiswaId)) ||
        idByNim.get(String(record?.nim || "").trim()) ||
        "";

      if (!mahasiswaId || !idByMahasiswa.has(mahasiswaId)) {
        skipped.push({ nim: record?.nim ?? null, reason: "Mahasiswa tidak terdaftar di kelas ini." });
        continue;
      }

      const grade = resolveGrade(record?.nilai);
      if (grade === undefined) {
        skipped.push({ nim: record?.nim ?? null, reason: "Nilai huruf tidak dikenal." });
        continue;
      }

      if (grade === null) {
        await prisma.nilaiAkademik.deleteMany({ where: { kelasId: id, mahasiswaId } });
        saved.push({ mahasiswaId, nilai: null });
        continue;
      }

      const catatan = record?.catatan ? String(record.catatan).trim().slice(0, 255) : null;

      await prisma.nilaiAkademik.upsert({
        where: { kelasId_mahasiswaId: { kelasId: id, mahasiswaId } },
        update: { nilai: grade.huruf, catatan, updatedBy: req.user.id },
        create: {
          kelasId: id,
          mahasiswaId,
          nilai: grade.huruf,
          catatan,
          updatedBy: req.user.id,
        },
      });
      saved.push({ mahasiswaId, nilai: grade.huruf });
    }

    return res.json({
      success: true,
      message: `Nilai ${kelas.nama} tersimpan untuk ${saved.length} mahasiswa.`,
      data: { saved, skipped },
    });
  } catch (err) {
    console.error("[KELAS] POST /:id/nilai error:", err);
    return res.status(500).json({ success: false, message: "Gagal menyimpan nilai: " + err.message });
  }
});

// ─── GET /api/kelas/:id/statistik ───────────────────────────────────────────
router.get("/:id/statistik", async (req, res) => {
  const { id } = req.params;

  try {
    const { error, kelas } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const [jadwals, members, setting] = await Promise.all([
      prisma.jadwalKelas.findMany({ where: { kelasId: id } }),
      prisma.kelasMahasiswa.findMany({
        where: { kelasId: id },
        include: { mahasiswa: { select: { id: true, nim: true, name: true } } },
      }),
      getPengaturanKuota(id),
    ]);

    const roster = members.map((m) => m.mahasiswa);
    const mahasiswaIds = roster.map((m) => m.id);
    const minPercent = setting.minAttendancePercent;

    // Kebijakan konversi keterlambatan menentukan bobot sesi LATE pada persentase hadir.
    // ALPHA: 2x terlambat = 1x alpha, jadi tiap pasangan terlambat menghanguskan satu sesi hadir.
    // TOLERANSI: tiap terlambat bernilai 0.5 sesi. MANUAL: terlambat dihitung penuh.
    const lateCredit = (late) => {
      if (setting.lateConversionPolicy === "ALPHA") return Math.ceil(late / 2);
      if (setting.lateConversionPolicy === "TOLERANSI") return late * 0.5;
      return late;
    };
    const attendancePercent = (present, late, total) =>
      total > 0 ? Math.round(((present + lateCredit(late)) / total) * 1000) / 10 : 0;

    // Data lama banyak yang kelasId-nya null, jadi record per mahasiswa terdaftar
    // tetap dihitung agar halaman tidak kosong.
    const records = mahasiswaIds.length
      ? await prisma.attendance.findMany({
          where: {
            mahasiswaId: { in: mahasiswaIds },
            OR: [{ kelasId: id }, { kelasId: null }],
          },
          select: {
            id: true,
            mahasiswaId: true,
            date: true,
            pertemuanKe: true,
            status: true,
            isLocationValid: true,
            latitude: true,
            longitude: true,
            checkIn: true,
          },
          orderBy: [{ date: "asc" }, { pertemuanKe: "asc" }],
        })
      : [];

    // ── Sesi: satu tanggal + pertemuan (bila ada) ────────────────────────────
    const sessionMap = new Map();
    for (const record of records) {
      const dateKey = record.date.toISOString().slice(0, 10);
      const key = `${dateKey}#${record.pertemuanKe ?? 0}`;
      if (!sessionMap.has(key)) {
        sessionMap.set(key, {
          key,
          date: dateKey,
          pertemuanKe: record.pertemuanKe ?? null,
          records: [],
        });
      }
      sessionMap.get(key).records.push(record);
    }

    const sessions = [...sessionMap.values()]
      .filter((session) => session.records.length >= (roster.length > 3 ? 2 : 1))
      .sort((a, b) => (a.date === b.date ? (a.pertemuanKe ?? 0) - (b.pertemuanKe ?? 0) : a.date.localeCompare(b.date)))
      .map((session, index) => {
        let present = 0;
        let late = 0;
        let absent = 0;
        let izin = 0;
        let sakit = 0;
        for (const record of session.records) {
          if (record.status === "PRESENT") present += 1;
          else if (record.status === "LATE") late += 1;
          else if (record.status === "ABSENT") absent += 1;
          else if (record.status === "IZIN") izin += 1;
          else if (record.status === "SAKIT") sakit += 1;
        }
        const total = session.records.length;
        return {
          key: session.key,
          urutan: index + 1,
          date: session.date,
          pertemuanKe: session.pertemuanKe,
          present,
          late,
          absent,
          izin,
          sakit,
          total,
          percent: attendancePercent(present, late, total),
        };
      });

    // ── Distribusi status keseluruhan ───────────────────────────────────────
    const distribution = [
      { status: "PRESENT", label: "Hadir", count: 0 },
      { status: "LATE", label: "Terlambat", count: 0 },
      { status: "IZIN", label: "Izin", count: 0 },
      { status: "SAKIT", label: "Sakit", count: 0 },
      { status: "ABSENT", label: "Alpa", count: 0 },
    ];
    for (const record of records) {
      const item = distribution.find((d) => d.status === record.status);
      if (item) item.count += 1;
    }
    const totalRecords = records.length;
    const distributionWithPercent = distribution.map((item) => ({
      ...item,
      percent: totalRecords > 0 ? Math.round((item.count / totalRecords) * 1000) / 10 : 0,
    }));

    // ── Per mahasiswa ──────────────────────────────────────────────────────
    const perStudent = roster.map((mhs) => {
      const own = records.filter((record) => record.mahasiswaId === mhs.id);
      const present = own.filter((r) => r.status === "PRESENT").length;
      const late = own.filter((r) => r.status === "LATE").length;
      const absent = own.filter((r) => r.status === "ABSENT").length;
      const izin = own.filter((r) => r.status === "IZIN").length;
      const sakit = own.filter((r) => r.status === "SAKIT").length;
      const total = own.length;
      const attended = Math.round((present + lateCredit(late)) * 10) / 10;
      const percent = attendancePercent(present, late, total);
      // Ketepatan waktu sengaja tetap memakai hadir murni agar tidak terdilusi kebijakan konversi.
      const onTimePercent = total > 0 ? Math.round((present / total) * 1000) / 10 : 0;

      return {
        id: mhs.id,
        nim: mhs.nim,
        name: mhs.name,
        total,
        present,
        late,
        absent,
        izin,
        sakit,
        attended,
        percent,
        onTimePercent,
        atRisk: total > 0 && percent < minPercent,
        absentRecordIds: own.filter((r) => r.status === "ABSENT").map((r) => r.id),
      };
    });

    const studentsWithData = perStudent.filter((s) => s.total > 0);
    const avgAttendancePercent = studentsWithData.length
      ? Math.round(
          (studentsWithData.reduce((sum, s) => sum + s.percent, 0) / studentsWithData.length) * 10
        ) / 10
      : 0;
    const avgOnTimePercent = studentsWithData.length
      ? Math.round(
          (studentsWithData.reduce((sum, s) => sum + s.onTimePercent, 0) / studentsWithData.length) * 10
        ) / 10
      : 0;

    const atRiskStudents = perStudent.filter((s) => s.atRisk);
    // Ambang kritis = 10 poin di bawah ambang UAS, sama dengan label di tabel Statistik Kelas.
    const criticalStudents = perStudent.filter(
      (s) => s.total > 0 && s.percent < minPercent - 10
    );
    const perfectStudents = perStudent.filter((s) => s.total > 0 && s.absent === 0 && s.percent === 100);

    // ── Kepatuhan geolokasi ─────────────────────────────────────────────────
    const located = records.filter((r) => r.isLocationValid !== false && r.latitude !== null);
    const validLocation = located.filter((r) => r.isLocationValid).length;

    return res.json({
      success: true,
      data: {
        kelas: {
          id: kelas.id,
          kode: kelas.kode,
          nama: kelas.nama,
          dosen: kelas.dosen,
          jadwals,
        },
        pengaturan: {
          minAttendancePercent: setting.minAttendancePercent,
          toleranceMinutes: setting.toleranceMinutes,
          lateConversionPolicy: setting.lateConversionPolicy,
          geofenceRadius: setting.geofenceRadius,
          geofenceLatitude: setting.geofenceLatitude,
          geofenceLongitude: setting.geofenceLongitude,
          maxAlphaSessions: setting.maxAlphaSessions,
          qrIntervalSeconds: setting.qrIntervalSeconds,
        },
        summary: {
          totalStudents: roster.length,
          studentsWithData: studentsWithData.length,
          totalSessions: sessions.length,
          totalRecords,
          present: distribution[0].count,
          late: distribution[1].count,
          izin: distribution[2].count,
          sakit: distribution[3].count,
          absent: distribution[4].count,
          avgAttendancePercent,
          avgOnTimePercent,
          atRiskCount: atRiskStudents.length,
          criticalCount: criticalStudents.length,
          perfectCount: perfectStudents.length,
          locationCompliancePercent:
            located.length > 0 ? Math.round((validLocation / located.length) * 1000) / 10 : 0,
          locationValidCount: validLocation,
          locationTotalCount: located.length,
        },
        sessions,
        distribution: distributionWithPercent,
        students: perStudent,
      },
    });
  } catch (err) {
    console.error("[KELAS] GET /:id/statistik error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat statistik kelas: " + err.message });
  }
});

// ─── GET /api/kelas/:id/attendance ──────────────────────────────────────────
// Mengambil data absensi mahasiswa kelas untuk tanggal atau pertemuan tertentu
router.get("/:id/attendance", async (req, res) => {
  const { id } = req.params;
  const { date, pertemuanKe } = req.query;

  try {
    const { error, kelas } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const todayWIB = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    const targetDateStr = date && date !== "undefined" ? date : todayWIB;
    const targetDate = new Date(`${targetDateStr}T00:00:00.000Z`);
    let targetPertemuan = pertemuanKe ? parseInt(pertemuanKe, 10) : null;

    // Tanpa pertemuanKe eksplisit, pakai sesi yang masih berjalan (sesi yang
    // dibuka dosen hari ini), lalu sesi terbaru pada tanggal tersebut.
    if (targetPertemuan === null) {
      const activeSession = getActiveGeofence(id);
      const activeDay = activeSession.updatedAt ? String(activeSession.updatedAt).slice(0, 10) : null;
      if (activeSession.pertemuanKe && activeDay === targetDateStr && activeSession.sessionOpen !== false) {
        targetPertemuan = Number(activeSession.pertemuanKe);
      } else {
        const latest = await prisma.attendance.findFirst({
          where: { kelasId: id, date: targetDate, pertemuanKe: { not: null } },
          orderBy: [{ pertemuanKe: "desc" }, { createdAt: "desc" }],
          select: { pertemuanKe: true },
        });
        if (latest?.pertemuanKe) targetPertemuan = latest.pertemuanKe;
      }
    }

    const enrolledMembers = await prisma.kelasMahasiswa.findMany({
      where: { kelasId: id },
      select: {
        mahasiswa: {
          select: {
            id: true,
            nim: true,
            name: true,
            jurusan: true,
            semester: true,
          },
        },
      },
      orderBy: { mahasiswa: { name: "asc" } },
    });

    // Sesi = satu pertemuan. Record lama tanpa pertemuanKe tetap terbaca lewat
    // filter tanggal agar halaman tidak kosong pada data historis.
    const attendanceFilter = targetPertemuan !== null
      ? { kelasId: id, date: targetDate, pertemuanKe: targetPertemuan }
      : { kelasId: id, date: targetDate };

    // Kolom dipilih eksplisit: `photo` berukuran mediumText dan polling menjadikan
    // payload penuh (belasan foto base64) sangat berat untuk halaman ini.
    const attendances = await prisma.attendance.findMany({
      where: attendanceFilter,
      select: {
        id: true,
        mahasiswaId: true,
        status: true,
        checkIn: true,
        checkOut: true,
        notes: true,
        latitude: true,
        longitude: true,
        distance: true,
        isLocationValid: true,
        aiVerification: true,
        pertemuanKe: true,
      },
    });

    const attendanceMap = new Map();
    attendances.forEach((att) => {
      attendanceMap.set(att.mahasiswaId, att);
    });

    const roster = enrolledMembers.map((em) => {
      const att = attendanceMap.get(em.mahasiswa.id);
      return {
        id: em.mahasiswa.id,
        mahasiswaId: em.mahasiswa.id,
        nim: em.mahasiswa.nim,
        name: em.mahasiswa.name,
        jurusan: em.mahasiswa.jurusan,
        semester: em.mahasiswa.semester,
        attendanceId: att ? att.id : null,
        status: att ? att.status : "NOT_RECORDED",
        checkIn: att ? att.checkIn : null,
        checkOut: att ? att.checkOut : null,
        notes: att ? att.notes : "",
        photo: null,
        hasPhoto: Boolean(att?.hasPhoto),
        latitude: att ? att.latitude : null,
        longitude: att ? att.longitude : null,
        distance: att ? att.distance : null,
        isLocationValid: att ? att.isLocationValid : false,
        aiVerification: att ? att.aiVerification : null,
        pertemuanKe: att?.pertemuanKe ?? targetPertemuan ?? 1,
      };
    });
    const stats = {
      total: roster.length,
      present: roster.filter((r) => r.status === "PRESENT").length,
      late: roster.filter((r) => r.status === "LATE").length,
      absent: roster.filter((r) => r.status === "ABSENT").length,
      izin: roster.filter((r) => r.status === "IZIN").length,
      sakit: roster.filter((r) => r.status === "SAKIT").length,
      notRecorded: roster.filter((r) => r.status === "NOT_RECORDED").length,
    };

    const responsePayload = {
      date: targetDateStr,
      kelas: {
        id: kelas.id,
        kode: kelas.kode,
        nama: kelas.nama,
        dosen: kelas.dosen,
        jadwals: kelas.jadwals,
      },
      jadwal: kelas.jadwals?.[0] || null,
      pertemuanKe: targetPertemuan ?? roster[0]?.pertemuanKe ?? 1,
      stats,
      students: roster,
      data: roster,
    };

    return res.json({
      success: true,
      data: responsePayload,
      students: roster,
      stats,
    });
  } catch (err) {
    console.error("[KELAS] GET /:id/attendance error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat absensi kelas: " + err.message });
  }
});

// ─── GET /api/kelas/:id/attendance/feed ─────────────────────────────────────
// Activity feed ringan: hanya presensi yang sudah check-in pada sesi berjalan.
router.get("/:id/attendance/feed", async (req, res) => {
  const { id } = req.params;
  const { date, pertemuanKe, limit = 10 } = req.query;

  try {
    const { error } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const todayWIB = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    const targetDateStr = date && date !== "undefined" ? date : todayWIB;
    const targetDate = new Date(`${targetDateStr}T00:00:00.000Z`);
    let targetPertemuan = pertemuanKe ? parseInt(pertemuanKe, 10) : null;

    if (targetPertemuan === null) {
      const activeSession = getActiveGeofence(id);
      const activeDay = activeSession.updatedAt ? String(activeSession.updatedAt).slice(0, 10) : null;
      if (activeSession.pertemuanKe && activeDay === targetDateStr && activeSession.sessionOpen !== false) {
        targetPertemuan = Number(activeSession.pertemuanKe);
      } else {
        const latest = await prisma.attendance.findFirst({
          where: { kelasId: id, date: targetDate, pertemuanKe: { not: null } },
          orderBy: [{ pertemuanKe: "desc" }, { createdAt: "desc" }],
          select: { pertemuanKe: true },
        });
        if (latest?.pertemuanKe) targetPertemuan = latest.pertemuanKe;
      }
    }

    const items = await prisma.attendance.findMany({
      where: {
        kelasId: id,
        date: targetDate,
        ...(targetPertemuan !== null ? { pertemuanKe: targetPertemuan } : {}),
        checkIn: { not: null },
      },
      select: {
        id: true,
        mahasiswaId: true,
        checkIn: true,
        status: true,
        distance: true,
        isLocationValid: true,
        hasPhoto: true,
        mahasiswa: { select: { nim: true, name: true } },
      },
      orderBy: [{ checkIn: "desc" }],
      take: Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50),
    });

    const feed = items.map((item) => ({
      id: item.id,
      mahasiswaId: item.mahasiswaId,
      nim: item.mahasiswa?.nim ?? null,
      name: item.mahasiswa?.name ?? "-",
      checkIn: item.checkIn,
      status: item.status,
      distance: item.distance,
      isLocationValid: item.isLocationValid,
      hasPhoto: Boolean(item.hasPhoto),
    }));

    return res.json({ success: true, data: { date: targetDateStr, pertemuanKe: targetPertemuan, feed } });
  } catch (err) {
    console.error("[KELAS] GET /:id/attendance/feed error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat aktivitas presensi: " + err.message });
  }
});

// ─── GET /api/kelas/:id/attendance/:attendanceId/photo ──────────────────────
// Foto bukti presensi diambil terpisah agar payload polling tetap ringan.
router.get("/:id/attendance/:attendanceId/photo", async (req, res) => {
  const { id, attendanceId } = req.params;

  try {
    const { error } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const record = await prisma.attendance.findFirst({
      where: { id: attendanceId, kelasId: id },
      select: { photo: true },
    });

    if (!record?.photo) {
      return res.status(404).json({ success: false, message: "Foto presensi tidak tersedia." });
    }

    return res.json({ success: true, data: { photo: record.photo } });
  } catch (err) {
    console.error("[KELAS] GET /:id/attendance/:attendanceId/photo error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat foto presensi: " + err.message });
  }
});

// ─── POST /api/kelas/:id/attendance ─────────────────────────────────────────
// Mencatat atau memperbarui absensi kelas (batch atau satuan)
router.post("/:id/attendance", async (req, res) => {
  const { id } = req.params;
  const { date, pertemuanKe, records, mahasiswaId, status, notes } = req.body;

  try {
    const { error, kelas } = await checkKelasAccess(id, req.user);
    if (error) return res.status(error.status).json({ success: false, message: error.message });

    const todayWIB = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    const targetDateStr = date && date !== "undefined" ? date : todayWIB;
    const targetDate = new Date(`${targetDateStr}T00:00:00.000Z`);
    const targetPertemuan = pertemuanKe ? parseInt(pertemuanKe, 10) : 1;

    let itemsToProcess = [];
    if (Array.isArray(records) && records.length > 0) {
      itemsToProcess = records;
    } else if (mahasiswaId && status) {
      itemsToProcess = [{ mahasiswaId, status, notes }];
    } else {
      return res.status(400).json({
        success: false,
        message: "Wajib mengirimkan array 'records' atau pasangan 'mahasiswaId' & 'status'.",
      });
    }

    const validStatuses = ["PRESENT", "LATE", "ABSENT", "IZIN", "SAKIT"];
    const now = new Date();
    const results = [];

    for (const item of itemsToProcess) {
      const identifier = item.mahasiswaId || item.nim;
      if (!identifier) continue;

      // Cari mahasiswa berdasarkan ID atau NIM
      const targetMhs = await prisma.mahasiswa.findFirst({
        where: {
          OR: [{ id: identifier }, { nim: String(identifier).trim() }],
        },
        select: { id: true, nim: true, name: true },
      });

      if (!targetMhs) continue;

      const rawStatus = (item.status || "PRESENT").toUpperCase();
      const attStatus = validStatuses.includes(rawStatus) ? rawStatus : "PRESENT";

      const existing = await prisma.attendance.findFirst({
        where: {
          mahasiswaId: targetMhs.id,
          kelasId: id,
          ...(targetPertemuan !== null ? { pertemuanKe: targetPertemuan } : { date: targetDate }),
        },
      });

      if (existing) {
        const updated = await prisma.attendance.update({
          where: { id: existing.id },
          data: {
            status: attStatus,
            pertemuanKe: targetPertemuan !== null ? targetPertemuan : existing.pertemuanKe,
            date: targetDate,
            checkIn: attStatus === "PRESENT" || attStatus === "LATE" ? (existing.checkIn || now) : null,
            notes: item.notes !== undefined ? item.notes : existing.notes,
          },
        });
        results.push(updated);
      } else {
        const created = await prisma.attendance.create({
          data: {
            mahasiswaId: targetMhs.id,
            kelasId: id,
            pertemuanKe: targetPertemuan,
            date: targetDate,
            status: attStatus,
            checkIn: attStatus === "PRESENT" || attStatus === "LATE" ? now : null,
            notes: item.notes || null,
          },
        });
        results.push(created);
      }
    }

    return res.json({
      success: true,
      message: `Berhasil mencatat absensi ${results.length} mahasiswa untuk kelas ${kelas.nama}.`,
      totalProcessed: results.length,
      data: results,
    });
  } catch (err) {
    console.error("[KELAS] POST /:id/attendance error:", err);
    return res.status(500).json({ success: false, message: "Gagal mencatat absensi: " + err.message });
  }
});

module.exports = router;

