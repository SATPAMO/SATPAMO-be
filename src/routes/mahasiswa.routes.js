const express = require("express");
const { body, query, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate } = require("../middleware/auth");
const { normalizeEmail } = require("../lib/activation");

const router = express.Router();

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

// ─── POST /api/mahasiswa/import-csv ──────────────────────────────────────────
// Import daftar mahasiswa dari CSV ke database master (upsert)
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

  const results = { inserted: 0, updated: 0, errors: [] };

  for (const s of students) {
    const nim = String(s.nim || "").trim();
    const name = String(s.name || s.nama || "").trim();
    const jurusan = String(s.jurusan || "").trim();
    const semester = parseInt(s.semester) || 1;
    // Email diabaikan — diisi sendiri oleh mahasiswa saat aktivasi.
    const email = null;

    if (!nim || !name || !jurusan) {
      results.errors.push({ nim, reason: "NIM, Nama, dan Jurusan wajib diisi." });
      continue;
    }

    try {
      const existing = await prisma.mahasiswa.findUnique({ where: { nim } });

      if (existing) {
        // Update data tapi jangan timpa password & email yang sudah diisi mahasiswa
        await prisma.mahasiswa.update({
          where: { nim },
          data: {
            name,
            jurusan,
            semester,
          },
        });
        results.updated++;
      } else {
        await prisma.mahasiswa.create({
          data: { nim, name, email, jurusan, semester, password: "" },
        });
        results.inserted++;
      }
    } catch (err) {
      results.errors.push({ nim, reason: err.message });
    }
  }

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
        jurusan: true,
        semester: true,
        createdAt: true,
        _count: { select: { attendances: true } },
      },
    });

    return res.json({ success: true, data: mahasiswas, total: mahasiswas.length });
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
          jadwals: { orderBy: { hari: "asc" } },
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
      jadwals: e.kelas.jadwals,
      totalMahasiswa: e.kelas._count.mahasiswas,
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
