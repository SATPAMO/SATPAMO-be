const express = require("express");
const { body, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate, requireRole } = require("../middleware/auth");

const router = express.Router();

router.use(authenticate);

const mataKuliahValidation = [
  body("kode")
    .trim()
    .notEmpty()
    .withMessage("Kode mata kuliah wajib diisi")
    .isLength({ max: 20 })
    .withMessage("Kode mata kuliah maksimal 20 karakter"),
  body("nama")
    .trim()
    .notEmpty()
    .withMessage("Nama mata kuliah wajib diisi")
    .isLength({ max: 150 })
    .withMessage("Nama mata kuliah maksimal 150 karakter"),
  body("sks")
    .optional({ values: "falsy" })
    .isInt({ min: 1, max: 12 })
    .withMessage("SKS harus berupa angka 1-12"),
  body("semester")
    .optional({ values: "falsy" })
    .isInt({ min: 1, max: 14 })
    .withMessage("Semester harus antara 1-14"),
];

function normalizePayload(body) {
  return {
    kode: String(body.kode || "").trim().toUpperCase(),
    nama: String(body.nama || "").trim(),
    sks: body.sks === undefined || body.sks === "" ? 3 : Number(body.sks),
    jurusan: String(body.jurusan || "").trim() || null,
    semester:
      body.semester === undefined || body.semester === "" ? null : Number(body.semester),
  };
}

// ─── GET /api/matakuliah ─────────────────────────────────────────────────────
// Katalog mata kuliah. Bisa difilter berdasarkan kata kunci, jurusan, semester.
router.get("/", async (req, res) => {
  const search = String(req.query.search || "").trim();
  const jurusan = String(req.query.jurusan || "").trim();
  const semester = Number(req.query.semester);
  const hasSemester = Number.isInteger(semester) && semester > 0;

  const and = [];
  if (search) {
    and.push({
      OR: [{ nama: { contains: search } }, { kode: { contains: search } }],
    });
  }
  if (jurusan) {
    and.push({ OR: [{ jurusan: null }, { jurusan: { contains: jurusan } }] });
  }
  if (hasSemester) {
    and.push({ OR: [{ semester: null }, { semester }] });
  }

  try {
    const list = await prisma.mataKuliah.findMany({
      where: and.length > 0 ? { AND: and } : {},
      include: { _count: { select: { kelas: true } } },
      orderBy: [{ nama: "asc" }, { kode: "asc" }],
    });

    return res.json({
      success: true,
      total: list.length,
      data: list.map(({ _count, ...item }) => ({ ...item, totalKelas: _count.kelas })),
    });
  } catch (err) {
    console.error("[MATAKULIAH] GET / error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat mata kuliah." });
  }
});

// ─── GET /api/matakuliah/:id ────────────────────────────────────────────────
router.get("/:id", async (req, res) => {
  try {
    const matkul = await prisma.mataKuliah.findUnique({
      where: { id: req.params.id },
      include: {
        kelas: {
          include: {
            dosen: { select: { id: true, username: true, email: true } },
            jadwals: true,
            _count: { select: { mahasiswas: true } },
          },
          orderBy: { kode: "asc" },
        },
        _count: { select: { kelas: true } },
      },
    });

    if (!matkul) {
      return res.status(404).json({ success: false, message: "Mata kuliah tidak ditemukan." });
    }

    const { _count, ...item } = matkul;
    return res.json({
      success: true,
      data: {
        ...item,
        totalKelas: _count.kelas,
        kelas: item.kelas.map(({ _count: kelasCount, ...k }) => ({
          ...k,
          totalMahasiswa: kelasCount.mahasiswas,
        })),
      },
    });
  } catch (err) {
    console.error("[MATAKULIAH] GET /:id error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat detail mata kuliah." });
  }
});

// ─── POST /api/matakuliah ───────────────────────────────────────────────────
router.post("/", requireRole("ADMIN", "DOSEN"), mataKuliahValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const payload = normalizePayload(req.body);

  try {
    const existing = await prisma.mataKuliah.findUnique({ where: { kode: payload.kode } });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: `Kode mata kuliah '${payload.kode}' sudah digunakan.`,
      });
    }

    const created = await prisma.mataKuliah.create({ data: payload });

    return res.status(201).json({
      success: true,
      message: "Mata kuliah berhasil ditambahkan.",
      data: { ...created, totalKelas: 0 },
    });
  } catch (err) {
    console.error("[MATAKULIAH] POST / error:", err);
    return res.status(500).json({ success: false, message: "Gagal menambah mata kuliah." });
  }
});

// ─── PUT /api/matakuliah/:id ────────────────────────────────────────────────
router.put("/:id", requireRole("ADMIN", "DOSEN"), mataKuliahValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const payload = normalizePayload(req.body);

  try {
    const existing = await prisma.mataKuliah.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Mata kuliah tidak ditemukan." });
    }

    if (payload.kode !== existing.kode) {
      const kodeDipakai = await prisma.mataKuliah.findUnique({ where: { kode: payload.kode } });
      if (kodeDipakai) {
        return res.status(400).json({
          success: false,
          message: `Kode mata kuliah '${payload.kode}' sudah digunakan.`,
        });
      }
    }

    const updated = await prisma.mataKuliah.update({
      where: { id: req.params.id },
      data: payload,
    });

    return res.json({
      success: true,
      message: "Mata kuliah berhasil diperbarui.",
      data: updated,
    });
  } catch (err) {
    console.error("[MATAKULIAH] PUT /:id error:", err);
    return res.status(500).json({ success: false, message: "Gagal memperbarui mata kuliah." });
  }
});

// ─── DELETE /api/matakuliah/:id ─────────────────────────────────────────────
// Tolak penghapusan selama mata kuliah masih dipakai oleh kelas.
router.delete("/:id", requireRole("ADMIN", "DOSEN"), async (req, res) => {
  try {
    const matkul = await prisma.mataKuliah.findUnique({
      where: { id: req.params.id },
      include: { _count: { select: { kelas: true } } },
    });

    if (!matkul) {
      return res.status(404).json({ success: false, message: "Mata kuliah tidak ditemukan." });
    }

    if (matkul._count.kelas > 0) {
      return res.status(400).json({
        success: false,
        message: `Mata kuliah ${matkul.nama} masih dipakai oleh ${matkul._count.kelas} kelas. Hapus relasinya terlebih dahulu.`,
      });
    }

    await prisma.mataKuliah.delete({ where: { id: req.params.id } });

    return res.json({ success: true, message: "Mata kuliah berhasil dihapus." });
  } catch (err) {
    console.error("[MATAKULIAH] DELETE /:id error:", err);
    return res.status(500).json({ success: false, message: "Gagal menghapus mata kuliah." });
  }
});

module.exports = router;
