const express = require("express");
const { body, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate } = require("../middleware/auth");
const {
  createStudentNotification,
  notifyKelasStudents,
  ensureTodayScheduleReminders,
} = require("../services/notification.service");

const router = express.Router();

router.use(authenticate);

function getInitials(name) {
  if (!name || name === "Sistem") return null;
  const parts = String(name).trim().split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return parts[0] ? parts[0].substring(0, 2).toUpperCase() : "DS";
}

function formatNotification(n) {
  return {
    id: n.id,
    mahasiswaId: n.mahasiswaId,
    kelasId: n.kelasId,
    sender: n.sender,
    title: n.title,
    categoryTag: n.categoryTag,
    body: n.body,
    type: n.type,
    timeSchedule: n.timeSchedule,
    classMode: n.classMode,
    roomLocation: n.roomLocation,
    actionLabel: n.actionLabel,
    actionUrl: n.actionUrl,
    avatarInitials: n.type === "DOSEN" ? getInitials(n.sender) : null,
    isRead: n.isRead,
    createdAt: n.createdAt,
  };
}

// ─── GET /api/notifications ───────────────────────────────────────────────────
router.get("/", async (req, res) => {
  try {
    if (req.user.role === "MAHASISWA") {
      await ensureTodayScheduleReminders(req.user.id);

      const items = await prisma.notification.findMany({
        where: { mahasiswaId: req.user.id },
        orderBy: { createdAt: "desc" },
        take: 50,
      });

      const unreadCount = items.filter((n) => !n.isRead).length;

      return res.json({
        success: true,
        data: items.map(formatNotification),
        unreadCount,
      });
    }

    // Dosen / Admin melihat notifikasi berdasarkan kelasId atau mahasiswaId
    const { kelasId, mahasiswaId } = req.query;
    const where = {};
    if (kelasId) where.kelasId = String(kelasId);
    if (mahasiswaId) where.mahasiswaId = String(mahasiswaId);

    if (req.user.role !== "ADMIN" && !kelasId && !mahasiswaId) {
      const ownKelas = await prisma.kelas.findMany({
        where: { dosenId: req.user.id },
        select: { id: true },
      });
      where.kelasId = { in: ownKelas.map((k) => k.id) };
    }

    const items = await prisma.notification.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    return res.json({
      success: true,
      data: items.map(formatNotification),
      unreadCount: items.filter((n) => !n.isRead).length,
    });
  } catch (err) {
    console.error("[NOTIFICATIONS] GET / error:", err);
    return res.status(500).json({
      success: false,
      message: "Gagal memuat notifikasi.",
    });
  }
});

// ─── PATCH /api/notifications/read-all ────────────────────────────────────────
router.patch("/read-all", async (req, res) => {
  try {
    const mahasiswaId =
      req.user.role === "MAHASISWA"
        ? req.user.id
        : req.body?.mahasiswaId;

    if (!mahasiswaId) {
      return res.status(400).json({
        success: false,
        message: "mahasiswaId wajib diisi.",
      });
    }

    const updated = await prisma.notification.updateMany({
      where: { mahasiswaId, isRead: false },
      data: { isRead: true },
    });

    return res.json({
      success: true,
      message: "Semua notifikasi ditandai sudah dibaca.",
      updatedCount: updated.count,
    });
  } catch (err) {
    console.error("[NOTIFICATIONS] PATCH /read-all error:", err);
    return res.status(500).json({
      success: false,
      message: "Gagal memperbarui status notifikasi.",
    });
  }
});

// ─── PATCH /api/notifications/:id/read ────────────────────────────────────────
router.patch("/:id/read", async (req, res) => {
  try {
    const notif = await prisma.notification.findUnique({
      where: { id: req.params.id },
    });

    if (!notif) {
      return res.status(404).json({
        success: false,
        message: "Notifikasi tidak ditemukan.",
      });
    }

    if (
      req.user.role === "MAHASISWA" &&
      notif.mahasiswaId !== req.user.id
    ) {
      return res.status(403).json({
        success: false,
        message: "Anda tidak memiliki akses ke notifikasi ini.",
      });
    }

    const updated = await prisma.notification.update({
      where: { id: req.params.id },
      data: { isRead: true },
    });

    return res.json({
      success: true,
      data: formatNotification(updated),
    });
  } catch (err) {
    console.error("[NOTIFICATIONS] PATCH /:id/read error:", err);
    return res.status(500).json({
      success: false,
      message: "Gagal menandai notifikasi dibaca.",
    });
  }
});

// ─── POST /api/notifications ──────────────────────────────────────────────────
const createNotifValidation = [
  body("title").trim().notEmpty().withMessage("Judul notifikasi wajib diisi"),
  body("body").trim().notEmpty().withMessage("Isi notifikasi wajib diisi"),
  body("kelasId").optional({ nullable: true }).isString(),
  body("mahasiswaId").optional({ nullable: true }).isString(),
  body("categoryTag").optional().isString(),
  body("type").optional().isIn(["SISTEM", "DOSEN"]),
  body("timeSchedule").optional({ nullable: true }).isString(),
  body("classMode").optional({ nullable: true }).isString(),
  body("roomLocation").optional({ nullable: true }).isString(),
  body("actionLabel").optional({ nullable: true }).isString(),
  body("actionUrl").optional({ nullable: true }).isString(),
];

router.post("/", createNotifValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  if (req.user.role === "MAHASISWA") {
    return res.status(403).json({
      success: false,
      message: "Hanya dosen atau admin yang dapat mengirim pengumuman notifikasi.",
    });
  }

  const {
    kelasId,
    mahasiswaId,
    sender,
    title,
    categoryTag,
    body: bodyText,
    type,
    timeSchedule,
    classMode,
    roomLocation,
    actionLabel,
    actionUrl,
  } = req.body;

  try {
    if (kelasId) {
      const kelas = await prisma.kelas.findUnique({
        where: { id: kelasId },
        select: { id: true, dosenId: true, nama: true },
      });
      if (!kelas) {
        return res.status(404).json({ success: false, message: "Kelas tidak ditemukan." });
      }
      if (req.user.role !== "ADMIN" && kelas.dosenId !== req.user.id) {
        return res.status(403).json({ success: false, message: "Anda tidak memiliki akses ke kelas ini." });
      }
    }

    // Target tunggal diprioritaskan: kelasId hanya dipakai sebagai konteks/validasi akses.
    if (mahasiswaId) {
      const created = await createStudentNotification({
        mahasiswaId,
        sender: sender || req.user.username || "Dosen",
        title,
        categoryTag: categoryTag || "Pesan Dosen",
        body: bodyText,
        type: type || "DOSEN",
        timeSchedule,
        classMode,
        roomLocation,
        actionLabel,
        actionUrl,
      });

      return res.status(201).json({
        success: true,
        message: "Notifikasi berhasil dikirim.",
        data: formatNotification(created),
      });
    }

    if (kelasId) {
      const kelas = await prisma.kelas.findUnique({
        where: { id: kelasId },
        select: { nama: true },
      });

      const result = await notifyKelasStudents({
        kelasId,
        sender: sender || req.user.username || "Dosen",
        title,
        categoryTag: categoryTag || `${kelas?.nama || "Kelas"} • Pengumuman`,
        body: bodyText,
        type: type || "DOSEN",
        timeSchedule,
        classMode,
        roomLocation,
        actionLabel,
        actionUrl,
      });

      return res.status(201).json({
        success: true,
        message: `Notifikasi berhasil dikirim ke ${result.count} mahasiswa.`,
        data: { sentCount: result.count },
      });
    }

    return res.status(400).json({
      success: false,
      message: "Tentukan kelasId atau mahasiswaId penerima notifikasi.",
    });
  } catch (err) {
    console.error("[NOTIFICATIONS] POST / error:", err);
    return res.status(500).json({
      success: false,
      message: "Gagal mengirim notifikasi: " + err.message,
    });
  }
});

module.exports = router;
