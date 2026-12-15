const express = require("express");
const multer = require("multer");
const { body, query, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate } = require("../middleware/auth");
const { normalizeEmail } = require("../lib/activation");
const { DEFAULT_PENGATURAN } = require("../lib/pengaturanKuota");
const { parseCsvString, parseExcelBuffer } = require("../lib/scheduleValidator");
const { resolveGrade, weightedAverage } = require("../lib/nilai");

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // max 10MB
});

/**
 * Upsert satu batch mahasiswa ke database master.
 * Email selalu dipaksa null: email pribadi hanya boleh diisi mahasiswa
 * sendiri lewat halaman aktivasi, bukan oleh pengimpor.
 */
async function importStudents(students) {
  const results = { inserted: 0, updated: 0, errors: [] };

  for (const s of students) {
    const nim = String(s.nim || "").trim();
    const name = String(s.name || s.nama || s.nama_mahasiswa || "").trim();
    const jurusan = String(s.jurusan || s.prodi || "").trim();
    const semester = parseInt(s.semester) || 1;

    if (!nim || !name || !jurusan) {
      results.errors.push({ nim, reason: "NIM, Nama, dan Jurusan wajib diisi." });
      continue;
    }

    try {
      const existing = await prisma.mahasiswa.findUnique({ where: { nim } });

      if (existing) {
        // Password & email milik mahasiswa tidak pernah ditimpa oleh import.
        await prisma.mahasiswa.update({
          where: { nim },
          data: { name, jurusan, semester },
        });
        results.updated++;
      } else {
        await prisma.mahasiswa.create({
          data: { nim, name, email: null, jurusan, semester, password: "" },
        });
        results.inserted++;
      }
    } catch (err) {
      results.errors.push({ nim, reason: err.message });
    }
  }

  return results;
}

// ─── GET /api/mahasiswa/public ────────────────────────────────────────────────
// Daftar mahasiswa publik untuk dropdown presensi (nim, name, jurusan)
router.get("/public", async (_req, res) => {
  try {
    const mahasiswas = await prisma.mahasiswa.findMany({
      select: { id: true, nim: true, name: true, jurusan: true, semester: true },
      orderBy: { name: "asc" },
    });
    return res.json({ success: true, data: mahasiswas });
  } catch (err) {
    console.error("[MAHASISWA] GET /public error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── POST /api/mahasiswa/import-file ─────────────────────────────────────────
// Import daftar mahasiswa dari file .xlsx / .xls / .csv ke database master (upsert).
// Multipart field 'file'. Kolom: nim, nama, jurusan, semester (jurusan wajib).
// Email pribadi tidak diterima dari import — diisi mahasiswa saat aktivasi.
router.post("/import-file", authenticate, upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      message: "File tidak ditemukan. Unggah file .xlsx, .xls, atau .csv pada field 'file'.",
    });
  }

  const originalName = (req.file.originalname || "").toLowerCase();
  const isExcel =
    originalName.endsWith(".xlsx") ||
    originalName.endsWith(".xls") ||
    req.file.mimetype.includes("sheet") ||
    req.file.mimetype.includes("excel");

  try {
    const rows = isExcel
      ? parseExcelBuffer(req.file.buffer)
      : parseCsvString(req.file.buffer.toString("utf-8"));

    if (!rows || rows.length === 0) {
      return res.status(400).json({
        success: false,
        message:
          "Data kosong atau format tidak dikenali. Pastikan file memiliki header nim, nama, dan jurusan.",
      });
    }

    const results = await importStudents(rows);

    return res.json({
      success: true,
      message: `Import selesai. ${results.inserted} data baru, ${results.updated} data diperbarui, ${results.errors.length} gagal.`,
      data: results,
    });
  } catch (err) {
    console.error("[MAHASISWA] POST /import-file error:", err);
    return res.status(500).json({
      success: false,
      message: "Gagal memproses file: " + err.message,
    });
  }
});

// ─── POST /api/mahasiswa/import-csv ──────────────────────────────────────────
// Import daftar mahasiswa dari JSON ke database master (upsert)
// Body: { students: [{ nim, name, jurusan, semester }] }
// Email pribadi tidak diterima dari import — diisi mahasiswa saat aktivasi.
router.post("/import-csv", authenticate, async (req, res) => {
  const { students } = req.body;

  if (!Array.isArray(students) || students.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Data students harus berupa array dan tidak boleh kosong.",
    });
  }

  const results = await importStudents(students);

  return res.json({
    success: true,
    message: `Import selesai. ${results.inserted} data baru, ${results.updated} data diperbarui, ${results.errors.length} gagal.`,
    data: results,
  });
});

// Semua route di bawah ini membutuhkan autentikasi
router.use(authenticate);

// ─── GET /api/mahasiswa ───────────────────────────────────────────────────────
// Query params: ?jurusan=TI&semester=3&search=budi
router.get("/", async (req, res) => {
  const { jurusan, semester, search } = req.query;

  try {
    const mahasiswas = await prisma.mahasiswa.findMany({
      where: {
        AND: [
          jurusan ? { jurusan: { contains: jurusan } } : {},
          semester ? { semester: parseInt(semester) } : {},
          search
            ? {
                OR: [
                  { name: { contains: search } },
                  { nim: { contains: search } },
                ],
              }
            : {},
        ],
      },
      orderBy: { name: "asc" },
      select: {
        id: true,
        nim: true,
        name: true,
        email: true,
        // Password tidak dikirim; hanya penanda apakah akun sudah diaktivasi
        // (password terisi). Email saja TIDAK cukup — ada baris lama hasil
        // seed yang punya email tetapi password-nya masih kosong.
        password: true,
        emailVerifiedAt: true,
        jurusan: true,
        semester: true,
        createdAt: true,
        _count: { select: { attendances: true } },
      },
    });

    const enriched = mahasiswas.map(({ password, ...rest }) => ({
      ...rest,
      isActivated: Boolean(password && password.trim() !== ""),
    }));

    return res.json({ success: true, data: enriched, total: enriched.length });
  } catch (err) {
    console.error("[MAHASISWA] GET / error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

async function fetchStudentEnrollments(mahasiswaId) {
  return prisma.kelasMahasiswa.findMany({
    where: { mahasiswaId },
    include: {
      kelas: {
        include: {
          dosen: { select: { id: true, username: true, email: true } },
          mataKuliah: true,
          jadwals: { orderBy: { hari: "asc" } },
          pengaturan: { select: { minAttendancePercent: true } },
          _count: { select: { mahasiswas: true } },
        },
      },
    },
    orderBy: { enrolledAt: "desc" },
  });
}

// ─── GET /api/mahasiswa/me/jadwal ─────────────────────────────────────────────
// Mengambil jadwal perkuliahan khusus untuk mahasiswa yang sedang login
router.get("/me/jadwal", async (req, res) => {
  if (req.user.role !== "MAHASISWA") {
    return res.status(403).json({
      success: false,
      message: "Endpoint ini khusus untuk akun mahasiswa yang login.",
    });
  }

  try {
    const enrollments = await fetchStudentEnrollments(req.user.id);

    const jadwals = [];
    for (const e of enrollments) {
      for (const j of e.kelas.jadwals) {
        jadwals.push({
          jadwalId: j.id,
          kelasId: e.kelas.id,
          kodeKelas: e.kelas.kode,
          namaKelas: e.kelas.nama,
          mataKuliah: e.kelas.mataKuliah,
          sks: e.kelas.mataKuliah ? e.kelas.mataKuliah.sks : null,
          dosen: e.kelas.dosen ? e.kelas.dosen.username : null,
          hari: j.hari,
          jamMulai: j.jamMulai,
          jamSelesai: j.jamSelesai,
          ruangan: j.ruangan,
        });
      }
    }

    return res.json({
      success: true,
      data: jadwals,
      totalKelas: enrollments.length,
      totalJadwal: jadwals.length,
    });
  } catch (err) {
    console.error("[MAHASISWA] GET /me/jadwal error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat jadwal: " + err.message });
  }
});

// ─── GET /api/mahasiswa/me/kelas ──────────────────────────────────────────────
// Mengambil daftar kelas yang diikuti oleh mahasiswa yang sedang login
router.get("/me/kelas", async (req, res) => {
  if (req.user.role !== "MAHASISWA") {
    return res.status(403).json({
      success: false,
      message: "Endpoint ini khusus untuk akun mahasiswa yang login.",
    });
  }

  try {
    const enrollments = await fetchStudentEnrollments(req.user.id);

    const classes = enrollments.map((e) => ({
      id: e.kelas.id,
      kode: e.kelas.kode,
      nama: e.kelas.nama,
      deskripsi: e.kelas.deskripsi,
      dosen: e.kelas.dosen,
      mataKuliah: e.kelas.mataKuliah,
      sks: e.kelas.mataKuliah ? e.kelas.mataKuliah.sks : null,
      jadwals: e.kelas.jadwals,
      totalMahasiswa: e.kelas._count.mahasiswas,
      minAttendancePercent:
        e.kelas.pengaturan?.minAttendancePercent ??
        DEFAULT_PENGATURAN.minAttendancePercent,
      enrolledAt: e.enrolledAt,
    }));

    return res.json({ success: true, data: classes, total: classes.length });
  } catch (err) {
    console.error("[MAHASISWA] GET /me/kelas error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat kelas: " + err.message });
  }
});

// ─── GET /api/mahasiswa/me/krs ────────────────────────────────────────────────
// Mengambil daftar mata kuliah aktif (KRS) mahasiswa yang sedang login
router.get("/me/krs", async (req, res) => {
  if (req.user.role !== "MAHASISWA") {
    return res.status(403).json({
      success: false,
      message: "Endpoint ini khusus untuk akun mahasiswa yang login.",
    });
  }

  try {
    const enrollments = await fetchStudentEnrollments(req.user.id);

    const krs = enrollments.map((e) => ({
      id: e.kelas.id,
      kelasId: e.kelas.id,
      kode: e.kelas.kode,
      kodeKelas: e.kelas.kode,
      nama: e.kelas.nama,
      namaKelas: e.kelas.nama,
      deskripsi: e.kelas.deskripsi,
      dosen: e.kelas.dosen ? e.kelas.dosen.username : null,
      dosenDetail: e.kelas.dosen,
      mataKuliah: e.kelas.mataKuliah,
      sks: e.kelas.mataKuliah ? e.kelas.mataKuliah.sks : 3,
      jadwals: e.kelas.jadwals,
      totalMahasiswa: e.kelas._count.mahasiswas,
      enrolledAt: e.enrolledAt,
      status: "AKTIF",
    }));

    return res.json({ success: true, data: krs, total: krs.length });
  } catch (err) {
    console.error("[MAHASISWA] GET /me/krs error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat KRS: " + err.message });
  }
});

// ─── GET /api/mahasiswa/me/hasil-studi ────────────────────────────────────────
// Transkrip mahasiswa login: daftar mata kuliah + nilai huruf dari dosen,
// dikelompokkan per semester, lengkap dengan IPS (per semester) dan IPK.
router.get("/me/hasil-studi", async (req, res) => {
  if (req.user.role !== "MAHASISWA") {
    return res.status(403).json({
      success: false,
      message: "Endpoint ini khusus untuk akun mahasiswa yang login.",
    });
  }

  try {
    const [enrollments, mahasiswa] = await Promise.all([
      fetchStudentEnrollments(req.user.id),
      prisma.mahasiswa.findUnique({
        where: { id: req.user.id },
        select: { semester: true, jurusan: true, nim: true, name: true },
      }),
    ]);

    const nilaiRows = await prisma.nilaiAkademik.findMany({
      where: { mahasiswaId: req.user.id },
      select: { kelasId: true, nilai: true, updatedAt: true },
    });
    const nilaiByKelas = new Map(nilaiRows.map((row) => [row.kelasId, row]));

    const activeSemester = mahasiswa?.semester || 1;

    const matkul = enrollments.map((e) => {
      const nilai = nilaiByKelas.get(e.kelas.id);
      const grade = nilai ? resolveGrade(nilai.nilai) : null;
      return {
        kelasId: e.kelas.id,
        kodeKelas: e.kelas.kode,
        namaKelas: e.kelas.nama,
        mataKuliah: e.kelas.mataKuliah
          ? { id: e.kelas.mataKuliah.id, kode: e.kelas.mataKuliah.kode, nama: e.kelas.mataKuliah.nama }
          : null,
        namaMatkul: e.kelas.mataKuliah?.nama || e.kelas.nama,
        sks: e.kelas.mataKuliah?.sks ?? 3,
        semester: e.kelas.mataKuliah?.semester ?? activeSemester,
        dosen: e.kelas.dosen ? e.kelas.dosen.username : null,
        nilai: grade && grade !== undefined ? grade.huruf : null,
        bobot: grade && grade !== undefined ? grade.bobot : null,
        dinilaiPada: nilai ? nilai.updatedAt : null,
      };
    });

    // Kelompokkan per semester; semester tanpa mata kuliah tidak dibuatkan kartu.
    const semesterMap = new Map();
    for (const item of matkul) {
      const key = item.semester || activeSemester;
      if (!semesterMap.has(key)) semesterMap.set(key, []);
      semesterMap.get(key).push(item);
    }

    const semesters = [...semesterMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([semester, items]) => {
        const dinilai = items.filter((i) => i.bobot !== null);
        return {
          semester,
          totalMatkul: items.length,
          totalSks: items.reduce((sum, i) => sum + i.sks, 0),
          sksDinilai: dinilai.reduce((sum, i) => sum + i.sks, 0),
          ips: weightedAverage(dinilai),
          matkul: items,
        };
      });

    // IPK hanya menghitung mata kuliah yang sudah punya nilai.
    const semuaDinilai = matkul
      .filter((i) => i.bobot !== null)
      .map((i) => ({ sks: i.sks, bobot: i.bobot }));

    return res.json({
      success: true,
      data: {
        mahasiswa: mahasiswa
          ? { nim: mahasiswa.nim, name: mahasiswa.name, jurusan: mahasiswa.jurusan, semester: activeSemester }
          : null,
        ipk: weightedAverage(semuaDinilai),
        totalSks: matkul.reduce((sum, i) => sum + i.sks, 0),
        sksDinilai: semuaDinilai.reduce((sum, i) => sum + i.sks, 0),
        totalMatkul: matkul.length,
        // true bila dosen belum mengisi satu pun nilai; mobile memakai ini untuk
        // membedakan "belum dinilai" dari IPK 0.00 yang sah.
        belumDinilai: semuaDinilai.length === 0,
        semesters,
      },
    });
  } catch (err) {
    console.error("[MAHASISWA] GET /me/hasil-studi error:", err);
    return res
      .status(500)
      .json({ success: false, message: "Gagal memuat hasil studi: " + err.message });
  }
});

// ─── GET /api/mahasiswa/:id ───────────────────────────────────────────────────
router.get("/:id", async (req, res) => {
  try {
    const mahasiswa = await prisma.mahasiswa.findUnique({
      where: { id: req.params.id },
      include: {
        attendances: {
          orderBy: { date: "desc" },
          take: 30,
        },
      },
    });

    if (!mahasiswa) {
      return res.status(404).json({ success: false, message: "Mahasiswa tidak ditemukan." });
    }

    return res.json({ success: true, data: mahasiswa });
  } catch (err) {
    console.error("[MAHASISWA] GET /:id error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── POST /api/mahasiswa ──────────────────────────────────────────────────────
const createValidation = [
  body("nim").trim().notEmpty().withMessage("NIM wajib diisi"),
  body("name").trim().isLength({ min: 2 }).withMessage("Nama minimal 2 karakter"),
  body("jurusan").trim().notEmpty().withMessage("Jurusan wajib diisi"),
  body("semester")
    .isInt({ min: 1, max: 14 })
    .withMessage("Semester harus antara 1-14"),
];

router.post("/", createValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { nim, name, jurusan, semester } = req.body;

  try {
    const existing = await prisma.mahasiswa.findUnique({ where: { nim } });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: `NIM ${nim} sudah terdaftar.`,
      });
    }

    const mahasiswa = await prisma.mahasiswa.create({
      data: { nim, name, jurusan, semester: parseInt(semester) },
    });

    return res.status(201).json({
      success: true,
      message: "Mahasiswa berhasil ditambahkan.",
      data: mahasiswa,
    });
  } catch (err) {
    console.error("[MAHASISWA] POST / error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── PUT /api/mahasiswa/:id ───────────────────────────────────────────────────
router.put("/:id", async (req, res) => {
  const { name, email, jurusan, semester } = req.body;

  try {
    const target = await prisma.mahasiswa.findUnique({
      where: { id: req.params.id },
      select: { email: true },
    });

    if (!target) {
      return res.status(404).json({ success: false, message: "Mahasiswa tidak ditemukan." });
    }

    // Email hanya boleh diisi bila masih kosong; tidak boleh menimpa email
    // yang sudah diklaim mahasiswa saat aktivasi.
    let emailPatch = {};
    if (email !== undefined && email !== null && email !== "") {
      if (target.email) {
        return res.status(409).json({
          success: false,
          message: "Email mahasiswa sudah terisi dan tidak dapat diubah dari panel ini.",
        });
      }
      const normalized = normalizeEmail(email);
      if (!normalized.ok) {
        return res.status(400).json({ success: false, message: normalized.reason });
      }
      emailPatch = { email: normalized.email };
    }

    const mahasiswa = await prisma.mahasiswa.update({
      where: { id: req.params.id },
      data: {
        ...(name && { name }),
        ...emailPatch,
        ...(jurusan && { jurusan }),
        ...(semester && { semester: parseInt(semester) }),
      },
    });

    return res.json({ success: true, message: "Data mahasiswa diperbarui.", data: mahasiswa });
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ success: false, message: "Mahasiswa tidak ditemukan." });
    }
    console.error("[MAHASISWA] PUT /:id error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── DELETE /api/mahasiswa/:id ────────────────────────────────────────────────
router.delete("/:id", async (req, res) => {
  try {
    await prisma.mahasiswa.delete({ where: { id: req.params.id } });
    return res.json({ success: true, message: "Mahasiswa berhasil dihapus." });
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ success: false, message: "Mahasiswa tidak ditemukan." });
    }
    console.error("[MAHASISWA] DELETE /:id error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

module.exports = router;
