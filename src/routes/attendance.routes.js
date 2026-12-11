const express = require("express");
const { body, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate, authenticateCheckIn, requireRole } = require("../middleware/auth");

const router = express.Router();

const { validateLocation, getActiveGeofence, setActiveGeofence } = require("../lib/geofence");
const {
  evaluateSessionWindow,
  formatMinutes,
  getCheckInBlockReason,
} = require("../lib/sessionWindow");
const { syncSessionState } = require("../lib/sessionSweep");
const { evaluateLocationMetadata } = require("../lib/locationGuard");
const { verifySelfieWithGemini } = require("../services/gemini.service");
const {
  createStudentNotification,
  notifyKelasStudents,
} = require("../services/notification.service");
const {
  getToleranceMinutes,
  getQrIntervalSeconds,
} = require("../lib/pengaturanKuota");

/**
 * Menentukan nomor pertemuan sesi hari ini untuk sebuah kelas.
 * Sesi kelas baru hanya terjadi di hari jadwalnya, jadi tanggal yang telah
 * dipakai sesi sebelumnya tidak boleh dipakai ulang. Dua kelas berbeda di hari
 * yang sama tetap mendapat pertemuan masing-masing.
 */
async function resolvePertemuanKe(kelasId, date, requested) {
  const requestedNum = parseInt(requested, 10);
  if (!isNaN(requestedNum) && requestedNum > 0) return requestedNum;

  const dateKey = date.toISOString().slice(0, 10);
  const existing = await prisma.attendance.findMany({
    where: { kelasId, date, pertemuanKe: { not: null } },
    select: { pertemuanKe: true },
    distinct: ["pertemuanKe"],
    orderBy: { pertemuanKe: "asc" },
  });

  // Tanggal ini sudah punya sesi: presensi lanjutan menempel ke sesi tersebut.
  if (existing.length > 0) {
    return existing[existing.length - 1].pertemuanKe;
  }

  // Sesi pertama hari ini: lanjutkan nomor pertemuan terakhir kelas.
  const maxPertemuan = await prisma.attendance.aggregate({
    where: { kelasId },
    _max: { pertemuanKe: true },
  });
  return (maxPertemuan._max.pertemuanKe || 0) + 1;
}

async function getAttendanceEligibility(mahasiswaId, kelasId) {
  if (!kelasId || kelasId === "global") {
    return { status: 403, message: "Pilih mata kuliah aktif untuk melakukan presensi." };
  }

  const kelas = await prisma.kelas.findUnique({
    where: { id: kelasId },
    select: { id: true },
  });
  if (!kelas) return { status: 404, message: "Mata kuliah presensi tidak ditemukan." };

  const enrollment = await prisma.kelasMahasiswa.findUnique({
    where: { kelasId_mahasiswaId: { kelasId, mahasiswaId } },
    select: { id: true },
  });
  if (!enrollment) {
    return { status: 403, message: "Anda belum terdaftar pada mata kuliah ini." };
  }

  if (getActiveGeofence(kelasId).sessionOpen !== true) {
    return { status: 403, message: "Belum ada sesi presensi aktif untuk mata kuliah ini." };
  }

  return null;
}

// ─── GET /api/attendance/session/geofence ─────────────────────────────────
// Mengambil status geofence aktif yang disetel dosen (Public / Mahasiswa & Dosen)
router.get("/session/geofence", async (req, res) => {
  const { kelasId } = req.query;
  const qrIntervalSeconds = await getQrIntervalSeconds(kelasId);

  // Sesi yang jadwalnya sudah lewat jam selesai langsung ditutup di sini,
  // sehingga status yang dibaca klien tidak pernah basi walau sweep telat.
  let session = getActiveGeofence(kelasId);
  let sessionWindow = null;

  if (kelasId && kelasId !== "global") {
    const kelas = await prisma.kelas.findUnique({
      where: { id: kelasId },
      select: {
        id: true,
        nama: true,
        jadwals: { select: { hari: true, jamMulai: true, jamSelesai: true } },
      },
    });

    if (kelas) {
      sessionWindow = evaluateSessionWindow(kelas.jadwals);
      syncSessionState(kelas);
      session = getActiveGeofence(kelasId);
    }
  }

  return res.json({
    success: true,
    data: { ...session, qrIntervalSeconds, sessionWindow },
  });
});

// ─── POST /api/attendance/session/geofence ────────────────────────────────
// Mengatur switch aktif/nonaktif, radius geofence, dan token QR/PIN dari web dosen
router.post("/session/geofence", authenticate, requireRole("ADMIN", "DOSEN"), async (req, res) => {
  const {
    kelasId,
    isActive,
    sessionOpen,
    radius,
    latitude,
    longitude,
    ruangan,
    pin,
    qrNonce,
    qrTimestamp,
    kelasNama,
    pertemuanKe,
  } = req.body;
  const prev = getActiveGeofence(kelasId);
  const reopenSession = sessionOpen === true && prev.sessionOpen === false;

  try {
    // Setiap kali sesi dibuka ulang hari ini, tentukan pertemuan aktif agar
    // pertemuan pertama dan kedua di tanggal yang sama dihitung terpisah.
    const todayWIB = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    const resolvedPertemuan = kelasId && kelasId !== "global"
      ? await resolvePertemuanKe(kelasId, new Date(`${todayWIB}T00:00:00.000Z`), pertemuanKe)
      : (pertemuanKe ? parseInt(pertemuanKe, 10) : undefined);

    // Dosen tidak boleh membuka sesi untuk kelas yang jadwalnya hari ini sudah selesai.
    if (sessionOpen === true && kelasId && kelasId !== "global") {
      const jadwals = await prisma.jadwalKelas.findMany({
        where: { kelasId },
        select: { hari: true, jamMulai: true, jamSelesai: true },
      });
      const window = evaluateSessionWindow(jadwals);
      if (window.status === "CLOSED") {
        return res.status(400).json({
          success: false,
          message: `Sesi presensi tidak dapat dibuka: jadwal kelas hari ini sudah berakhir pukul ${formatMinutes(
            window.endMinutes
          )} WIB.`,
          data: window,
        });
      }
    }

    const updated = setActiveGeofence({
      kelasId,
      isActive,
      sessionOpen,
      radius,
      latitude,
      longitude,
      ruangan,
      pin,
      qrNonce,
      qrTimestamp,
      kelasNama,
      ...(resolvedPertemuan ? { pertemuanKe: resolvedPertemuan } : {}),
      // Penutupan manual dicatat agar sweep tidak membukanya kembali otomatis.
      ...(sessionOpen === false && { closedBy: req.user?.username || req.user?.id || null }),
    });

    if (reopenSession && kelasId && kelasId !== "global" && prev.pertemuanKe === resolvedPertemuan) {
      notifyKelasStudents({
        kelasId,
        sender: "Sistem",
        title: `Sesi Presensi ${kelasNama || "Kelas"} Dibuka`,
        categoryTag: "SESI PRESENSI AKTIF",
        body: `Sesi presensi${ruangan ? ` di ${ruangan}` : ""} sudah dibuka oleh dosen. Segera lakukan scan QR atau selfie check-in.`,
        type: "SISTEM",
        roomLocation: updated.ruangan || null,
        skipRecentMinutes: 30,
      }).catch((err) => console.error("[NOTIFICATION] geofence trigger error:", err));
    }

    const messageParts = [];
    if (sessionOpen !== undefined) {
      messageParts.push(
        updated.sessionOpen
          ? "Sesi presensi DIBUKA. Mahasiswa dapat check-in sesuai jam jadwal."
          : "Sesi presensi DITUTUP. Mahasiswa tidak dapat check-in lagi."
      );
    }
    if (isActive !== undefined) {
      messageParts.push(
        updated.isActive
          ? `Area geofence DIAKTIFKAN dengan radius ${updated.radius}m (${updated.ruangan || "ruang kelas"}). Mahasiswa harus berada di dalam area.`
          : "Area geofence DINONAKTIFKAN (Bebas Lokasi). Mahasiswa dapat presensi tanpa batasan jarak."
      );
    }

    return res.json({
      success: true,
      message: messageParts.join(" ") || "Sesi presensi diperbarui.",
      data: updated,
    });
  } catch (err) {
    console.error("[ATTENDANCE] POST /session/geofence error:", err);
    return res.status(500).json({ success: false, message: "Gagal memperbarui sesi presensi." });
  }
});

// ─── POST /api/attendance/qr-check-in ─────────────────────────────────────
// Presensi mahasiswa melalui Scan QR Code layar dosen atau PIN Darurat
const qrCheckInValidation = [
  body("mahasiswaId").notEmpty().withMessage("mahasiswaId wajib diisi"),
  body("qrCode").optional().isString(),
  body("pin").optional().isString(),
  body("kelasId").optional().isString(),
  body("latitude").optional({ nullable: true }).isFloat(),
  body("longitude").optional({ nullable: true }).isFloat(),
  body("notes").optional().isString(),
  body("isMocked").optional(),
  body("accuracy").optional({ nullable: true }),
  body("altitude").optional({ nullable: true }),
  body("speed").optional({ nullable: true }),
  body("deviceTimestamp").optional({ nullable: true }).isString(),
  body("deviceFlags").optional({ nullable: true }),
];

router.post("/qr-check-in", authenticateCheckIn, qrCheckInValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const {
    mahasiswaId,
    qrCode,
    pin,
    kelasId,
    latitude,
    longitude,
    notes,
    isMocked,
    accuracy,
    deviceTimestamp,
    deviceFlags,
  } = req.body;

  if ((!qrCode || !qrCode.trim()) && (!pin || !pin.trim())) {
    return res.status(400).json({
      success: false,
      message: "Kode QR atau PIN presensi wajib disertakan.",
    });
  }

  // Mahasiswa yang login hanya boleh presensi atas namanya sendiri.
  if (req.user?.role === "MAHASISWA" && req.user.id !== mahasiswaId) {
    return res.status(403).json({
      success: false,
      message: "Presensi hanya dapat dilakukan untuk akun Anda sendiri.",
    });
  }

  try {
    let resolvedKelasId = kelasId ? String(kelasId) : null;
    let parsedQr = null;

    if (qrCode && qrCode.trim().startsWith("{")) {
      try {
        parsedQr = JSON.parse(qrCode.trim());
      } catch {
        return res.status(400).json({ success: false, message: "Format kode QR tidak valid." });
      }
      if (parsedQr.app !== "SATPAMO") {
        return res.status(400).json({ success: false, message: "QR code bukan milik sistem presensi SATPAMO." });
      }

      if (parsedQr.kelasId) {
        resolvedKelasId = String(parsedQr.kelasId);
      } else if (!resolvedKelasId && parsedQr.kelas && parsedQr.kelas !== "Tidak Ada Sesi Terjadwal") {
        const kelasText = String(parsedQr.kelas).toLowerCase();
        const allKelas = await prisma.kelas.findMany({
          select: { id: true, kode: true, nama: true },
        });
        const matched = allKelas.find(
          (k) => kelasText.includes(k.kode.toLowerCase()) || kelasText.includes(k.nama.toLowerCase())
        );
        if (matched) resolvedKelasId = matched.id;
      }
    }

    if (!resolvedKelasId || resolvedKelasId === "global") {
      return res.status(403).json({
        success: false,
        message: "QR/PIN tidak terkait dengan mata kuliah aktif.",
      });
    }

    const mahasiswa = await prisma.mahasiswa.findUnique({
      where: { id: mahasiswaId },
    });

    if (!mahasiswa) {
      return res.status(404).json({
        success: false,
        message: "Data mahasiswa tidak ditemukan.",
      });
    }

    const eligibility = await getAttendanceEligibility(mahasiswaId, resolvedKelasId);
    if (eligibility) {
      return res.status(eligibility.status).json({ success: false, message: eligibility.message });
    }

    const previousRecord = await prisma.attendance.findFirst({
      where: { mahasiswaId, latitude: { not: null }, longitude: { not: null } },
      orderBy: { checkIn: "desc" },
      select: { latitude: true, longitude: true, checkIn: true },
    });

    const metadata = evaluateLocationMetadata(
      { isMocked, accuracy, deviceTimestamp, latitude, longitude, deviceFlags },
      {
        previous: previousRecord,
        now: new Date(),
        // Saat geofence aktif, akurasi wajib ada agar jarak tidak dihitung
        // dari titik yang tidak akurat.
        requireAccuracy: Boolean(getActiveGeofence(kelasId).isActive),
      }
    );
    if (!metadata.ok) {
      return res.status(403).json({
        success: false,
        message: metadata.reason,
        details: { locationMetadata: metadata.flags },
      });
    }

    let verifyMethod = "QR";
    let ruangLabel = null;

    if (qrCode && qrCode.trim()) {
      const raw = qrCode.trim();

      if (raw.startsWith("{")) {
        if (parsedQr.timestamp) {
          const qrIntervalSeconds = await getQrIntervalSeconds(resolvedKelasId);
          const ttlMs = Math.max(60, qrIntervalSeconds * 4) * 1000;
          const ageMs = Date.now() - Number(parsedQr.timestamp);
          if (isNaN(ageMs) || ageMs > ttlMs) {
            return res.status(400).json({
              success: false,
              message: "Kode QR sudah kedaluwarsa. Minta dosen memperbarui QR di layar.",
            });
          }
        }

        if (parsedQr.ruang) ruangLabel = String(parsedQr.ruang);

        const activeSession = getActiveGeofence(resolvedKelasId);
        if (activeSession.qrNonce && parsedQr.nonce) {
          const nonceMatch = String(parsedQr.nonce) === String(activeSession.qrNonce);
          const pinMatch =
            parsedQr.pin && activeSession.pin && String(parsedQr.pin) === String(activeSession.pin);
          if (!nonceMatch && !pinMatch) {
            return res.status(400).json({
              success: false,
              message: "Token QR sudah diperbarui oleh dosen. Silakan scan QR terbaru di layar.",
            });
          }
        }
      } else if (raw.toUpperCase().startsWith("SATPAMO:")) {
        const extractedPin = raw.substring(8).trim();
        const activeSession = getActiveGeofence(resolvedKelasId);
        if (!activeSession.pin || extractedPin !== String(activeSession.pin)) {
          return res.status(400).json({
            success: false,
            message: "Kode QR tidak cocok dengan sesi presensi aktif.",
          });
        }
      } else {
        const activeSession = getActiveGeofence(resolvedKelasId);
        const matchesPin = activeSession.pin && raw === String(activeSession.pin);
        const matchesNonce = activeSession.qrNonce && raw.toUpperCase() === String(activeSession.qrNonce).toUpperCase();
        if (!matchesPin && !matchesNonce) {
          return res.status(400).json({
            success: false,
            message: "Kode QR manual tidak valid atau tidak cocok dengan sesi aktif.",
          });
        }
      }
    } else if (pin && pin.trim()) {
      verifyMethod = "PIN";
      const cleanPin = pin.trim();
      const activeSession = getActiveGeofence(resolvedKelasId);
      if (!activeSession.pin || cleanPin !== String(activeSession.pin)) {
        return res.status(400).json({
          success: false,
          message: "Kode PIN presensi salah atau sudah diperbarui dosen.",
        });
      }
    }

    // Gerbang waktu: presensi hanya diterima di dalam jam jadwal kelas (WIB).
    const blockReason = await getCheckInBlockReason(resolvedKelasId);
    if (blockReason) {
      return res.status(403).json({
        success: false,
        message: blockReason,
      });
    }

    // Validasi Geofence
    const activeSession = getActiveGeofence(resolvedKelasId);

    // Sesi ditutup dosen atau sudah berakhir otomatis -> tolak sebelum cek radius.
    if (activeSession.sessionOpen === false) {
      return res.status(403).json({
        success: false,
        message: "Sesi presensi sudah ditutup. Mahasiswa tidak dapat check-in lagi.",
      });
    }

    const hasCoords =
      latitude !== undefined &&
      latitude !== null &&
      longitude !== undefined &&
      longitude !== null &&
      !isNaN(parseFloat(latitude)) &&
      !isNaN(parseFloat(longitude));

    let geoResult;
    if (hasCoords) {
      geoResult = validateLocation(parseFloat(latitude), parseFloat(longitude), resolvedKelasId);
      if (!geoResult.isValid) {
        return res.status(403).json({
          success: false,
          message: `Presensi ditolak: Anda berada di luar area geofence (${geoResult.distance}m). Batas toleransi adalah ${geoResult.maxRadius}m dari ${geoResult.ruangan || "ruang kelas"}.`,
          details: geoResult,
        });
      }
    } else if (activeSession.isActive) {
      return res.status(400).json({
        success: false,
        message: "Lokasi GPS diperlukan karena geofence kelas sedang aktif. Pastikan GPS HP menyala.",
      });
    } else {
      geoResult = {
        isSessionActive: true,
        isGeofenceActive: false,
        isValid: true,
        distance: 0,
        centerLat: activeSession.latitude,
        centerLon: activeSession.longitude,
        maxRadius: activeSession.radius,
        ruangan: ruangLabel || activeSession.ruangan,
        reason: "Bebas Lokasi: Area geofence dinonaktifkan oleh dosen.",
      };
    }

    // Tanggal & waktu WIB
    const now = new Date();
    const dateStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(now);
    const todayDate = new Date(`${dateStr}T00:00:00.000Z`);

    const HARI_MAP = ["MINGGU", "SENIN", "SELASA", "RABU", "KAMIS", "JUMAT", "SABTU"];
    const wibDateStr = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Jakarta",
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    }).formatToParts(now);
    const currentHourWIB = parseInt(wibDateStr.find((p) => p.type === "hour")?.value || "0", 10);
    const currentMinuteWIB = parseInt(wibDateStr.find((p) => p.type === "minute")?.value || "0", 10);
    const currentMinutesWIB = currentHourWIB * 60 + currentMinuteWIB;

    // Cek jadwal kelas hari ini untuk menentukan PRESENT vs LATE
    let status = "PRESENT";
    if (resolvedKelasId) {
      const jakartaDayIndex = new Date(
        now.toLocaleString("en-US", { timeZone: "Asia/Jakarta" })
      ).getDay();
      const todayHari = HARI_MAP[jakartaDayIndex];
      const jadwal = await prisma.jadwalKelas.findFirst({
        where: { kelasId: resolvedKelasId, hari: todayHari },
      });
      if (jadwal?.jamMulai) {
        const [jmH, jmM] = jadwal.jamMulai.split(":").map((n) => parseInt(n, 10));
        if (!isNaN(jmH) && !isNaN(jmM)) {
          const startMin = jmH * 60 + jmM;
          const toleranceMinutes = await getToleranceMinutes(resolvedKelasId);
          if (currentMinutesWIB > startMin + toleranceMinutes) {
            status = "LATE";
          }
        }
      }
    }

    const aiVerification = {
      verdict: "APPROVED",
      isRealPerson: true,
      isFaceClear: true,
      spoofDetected: false,
      confidence: 100,
      reason: `Terverifikasi via ${verifyMethod === "PIN" ? "PIN Presensi Dosen" : "Scan QR Kelas"}`,
      environment: ruangLabel || geoResult.ruangan || "Ruang Kelas",
    };

    const resolvedPertemuan = resolvedKelasId
      ? await resolvePertemuanKe(resolvedKelasId, todayDate)
      : null;

    const existing = await prisma.attendance.findFirst({
      where: {
        mahasiswaId,
        date: todayDate,
        ...(resolvedKelasId
          ? { kelasId: resolvedKelasId, ...(resolvedPertemuan ? { pertemuanKe: resolvedPertemuan } : {}) }
          : { kelasId: null }),
      },
    });

    const noteDetails = [`[${verifyMethod}] Terverifikasi di ${ruangLabel || geoResult.ruangan || "ruang kelas"}`];
    if (notes) noteDetails.push(notes);

    const attendancePayload = {
      mahasiswaId,
      kelasId: resolvedKelasId,
      pertemuanKe: resolvedPertemuan,
      date: todayDate,
      checkIn: now,
      status,
      latitude: hasCoords ? parseFloat(latitude) : null,
      longitude: hasCoords ? parseFloat(longitude) : null,
      distance: geoResult.distance,
      isLocationValid: geoResult.isValid,
      aiVerification,
      notes: noteDetails.join(" | "),
    };

    let record;
    if (existing) {
      record = await prisma.attendance.update({
        where: { id: existing.id },
        data: attendancePayload,
        include: {
          mahasiswa: { select: { nim: true, name: true, jurusan: true, semester: true } },
          kelas: { select: { id: true, kode: true, nama: true } },
        },
      });
    } else {
      record = await prisma.attendance.create({
        data: attendancePayload,
        include: {
          mahasiswa: { select: { nim: true, name: true, jurusan: true, semester: true } },
          kelas: { select: { id: true, kode: true, nama: true } },
        },
      });
    }

    createStudentNotification({
      mahasiswaId,
      kelasId: resolvedKelasId,
      sender: "Sistem",
      title: status === "LATE" ? "Presensi QR Tercatat (Terlambat)" : "Presensi QR Berhasil",
      categoryTag: "STATUS PRESENSI",
      body: `Kehadiran ${record.kelas?.nama ? `kelas ${record.kelas.nama} ` : ""}via ${verifyMethod === "PIN" ? "PIN" : "Scan QR"} tercatat sebagai ${status === "LATE" ? "Terlambat" : "Hadir"}.`,
      type: "SISTEM",
      roomLocation: ruangLabel || geoResult.ruangan || null,
    }).catch((err) => console.error("[NOTIFICATION] qr-check-in trigger error:", err));

    return res.status(201).json({
      success: true,
      message: status === "LATE"
        ? "Presensi QR berhasil dicatat (Terlambat)."
        : "Presensi QR berhasil diverifikasi dan dicatat!",
      data: formatRecord(record),
      verification: {
        location: { ...geoResult, isMocked: false, accuracy: metadata.flags.accuracy },
        ai: aiVerification,
      },
    });
  } catch (err) {
    console.error("[ATTENDANCE] QR check-in error:", err);
    return res.status(500).json({ success: false, message: "Gagal memproses presensi QR: " + err.message });
  }
});

// ─── POST /api/attendance/check-in ────────────────────────────────────────
// Presensi mandiri mahasiswa dengan Selfie + Lokasi GPS (Publik, tanpa wajib login Dosen)
const checkInValidation = [
  body("mahasiswaId").notEmpty().withMessage("mahasiswaId wajib diisi"),
  body("photo").notEmpty().withMessage("Foto selfie wajib disertakan"),
  body("latitude").isFloat().withMessage("Latitude harus berupa angka"),
  body("longitude").isFloat().withMessage("Longitude harus berupa angka"),
  body("notes").optional().isString(),
  body("kelasId").optional().isString(),
  body("pertemuanKe").optional().isInt(),
  body("isMocked").optional(),
  body("accuracy").optional({ nullable: true }),
  body("altitude").optional({ nullable: true }),
  body("speed").optional({ nullable: true }),
  body("deviceTimestamp").optional({ nullable: true }).isString(),
  body("deviceFlags").optional({ nullable: true }),
];

router.post("/check-in", authenticateCheckIn, checkInValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const {
    mahasiswaId,
    photo,
    latitude,
    longitude,
    notes,
    kelasId,
    pertemuanKe,
    isMocked,
    accuracy,
    deviceTimestamp,
    deviceFlags,
  } = req.body;

  // Mahasiswa yang login hanya boleh presensi atas namanya sendiri.
  if (req.user?.role === "MAHASISWA" && req.user.id !== mahasiswaId) {
    return res.status(403).json({
      success: false,
      message: "Presensi hanya dapat dilakukan untuk akun Anda sendiri.",
    });
  }

  try {
    // 1. Cek apakah mahasiswa terdaftar
    const mahasiswa = await prisma.mahasiswa.findUnique({
      where: { id: mahasiswaId },
    });

    if (!mahasiswa) {
      return res.status(404).json({
        success: false,
        message: "Data mahasiswa tidak ditemukan.",
      });
    }

    const eligibility = await getAttendanceEligibility(mahasiswaId, kelasId);
    if (eligibility) {
      return res.status(eligibility.status).json({ success: false, message: eligibility.message });
    }

    // 2. Tolak metadata lokasi yang menandakan fake GPS sebelum verifikasi mahal.
    const previousRecord = await prisma.attendance.findFirst({
      where: { mahasiswaId, latitude: { not: null }, longitude: { not: null } },
      orderBy: { checkIn: "desc" },
      select: { latitude: true, longitude: true, checkIn: true },
    });

    const metadata = evaluateLocationMetadata(
      { isMocked, accuracy, deviceTimestamp, latitude, longitude, deviceFlags },
      {
        previous: previousRecord,
        now: new Date(),
        // Saat geofence aktif, akurasi wajib ada agar jarak tidak dihitung
        // dari titik yang tidak akurat.
        requireAccuracy: Boolean(getActiveGeofence(kelasId).isActive),
      }
    );
    if (!metadata.ok) {
      return res.status(403).json({
        success: false,
        message: metadata.reason,
        details: { locationMetadata: metadata.flags },
      });
    }

    // 3. Tentukan tanggal hari ini (berdasarkan WIB)
    const now = new Date();
    const dateStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(now);
    const todayDate = new Date(`${dateStr}T00:00:00.000Z`);

    // 3. Gerbang waktu: presensi selfie hanya diterima di dalam jam jadwal kelas (WIB).
    const blockReason = await getCheckInBlockReason(kelasId, now);
    if (blockReason) {
      return res.status(403).json({ success: false, message: blockReason });
    }

    // 4. Validasi Lokasi Dinamis (Geofencing Aktif dari Web Dosen)
    const geoResult = validateLocation(parseFloat(latitude), parseFloat(longitude), kelasId);

    // Jika sesi sudah ditutup dosen / otomatis berakhir
    if (!geoResult.isSessionActive) {
      return res.status(403).json({
        success: false,
        message: geoResult.reason || "Presensi ditolak: Sesi presensi belum dibuka oleh dosen di web.",
        details: geoResult,
      });
    }

    // Jika mahasiswa di luar radius geofence yang ditentukan dosen (misal > 100m)
    if (!geoResult.isValid) {
      return res.status(403).json({
        success: false,
        message: `Presensi ditolak: Anda berada di luar area geofence (${geoResult.distance}m). Batas toleransi adalah ${geoResult.maxRadius}m dari ${geoResult.ruangan || "ruang kelas"}.`,
        details: geoResult,
      });
    }

    // 4. Verifikasi Foto Selfie dengan Gemini AI Vision
    const aiResult = await verifySelfieWithGemini(photo);

    // 5. Tentukan Status Kehadiran
    // Bandingkan jam check-in WIB dengan jam mulai jadwal kelas + toleransi setting.
    const timeParts = new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta",
      hour: "numeric",
      minute: "numeric",
      hour12: false,
    }).formatToParts(now);
    const currentHourWIB = parseInt(timeParts.find((p) => p.type === "hour")?.value || "0", 10);
    const currentMinuteWIB = parseInt(timeParts.find((p) => p.type === "minute")?.value || "0", 10);
    const currentMinutesWIB = currentHourWIB * 60 + currentMinuteWIB;

    const HARI_MAP = ["MINGGU", "SENIN", "SELASA", "RABU", "KAMIS", "JUMAT", "SABTU"];
    const toleranceMinutes = await getToleranceMinutes(kelasId);

    let isPastCutoff = false;
    if (kelasId) {
      const jakartaDayIndex = new Date(
        now.toLocaleString("en-US", { timeZone: "Asia/Jakarta" })
      ).getDay();
      const todayHari = HARI_MAP[jakartaDayIndex];
      const jadwal = await prisma.jadwalKelas.findFirst({
        where: { kelasId, hari: todayHari },
      });

      if (jadwal?.jamMulai) {
        const [jmH, jmM] = jadwal.jamMulai.split(":").map((n) => parseInt(n, 10));
        if (!isNaN(jmH) && !isNaN(jmM)) {
          isPastCutoff = currentMinutesWIB > jmH * 60 + jmM + toleranceMinutes;
        }
      }
    }

    let status = "PRESENT";
    if (aiResult.verdict === "REJECTED") {
      status = "ABSENT";
    } else if (isPastCutoff) {
      status = "LATE";
    }

    const noteDetails = [];
    if (notes) noteDetails.push(notes);
    if (!geoResult.isValid) {
      noteDetails.push(`[Geofence] Di luar radius kampus (${geoResult.distance}m)`);
    }
    if (aiResult.verdict !== "VERIFIED") {
      noteDetails.push(`[AI] ${aiResult.reason}`);
    }

    // 6. Simpan atau perbarui record kehadiran
    const resolvedPertemuan = kelasId
      ? await resolvePertemuanKe(kelasId, todayDate, pertemuanKe)
      : (pertemuanKe ? parseInt(pertemuanKe) : null);

    const existing = await prisma.attendance.findFirst({
      where: {
        mahasiswaId,
        date: todayDate,
        ...(kelasId
          ? { kelasId, ...(resolvedPertemuan ? { pertemuanKe: resolvedPertemuan } : {}) }
          : { kelasId: null }),
      },
    });

    const attendancePayload = {
      mahasiswaId,
      kelasId: kelasId || null,
      pertemuanKe: resolvedPertemuan,
      date: todayDate,
      checkIn: now,
      status,
      photo,
      hasPhoto: Boolean(photo),
      latitude: parseFloat(latitude),
      longitude: parseFloat(longitude),
      distance: geoResult.distance,
      isLocationValid: geoResult.isValid,
      aiVerification: aiResult,
      notes: noteDetails.join(" | ") || null,
    };

    let record;
    if (existing) {
      record = await prisma.attendance.update({
        where: { id: existing.id },
        data: attendancePayload,
        include: {
          mahasiswa: { select: { nim: true, name: true, jurusan: true, semester: true } },
          kelas: { select: { id: true, kode: true, nama: true } },
        },
      });
    } else {
      record = await prisma.attendance.create({
        data: attendancePayload,
        include: {
          mahasiswa: { select: { nim: true, name: true, jurusan: true, semester: true } },
          kelas: { select: { id: true, kode: true, nama: true } },
        },
      });
    }

    createStudentNotification({
      mahasiswaId,
      kelasId: kelasId || null,
      sender: "Sistem",
      title: status === "ABSENT" ? "Verifikasi Selfie Ditolak" : "Presensi Selfie Tercatat",
      categoryTag: "STATUS PRESENSI",
      body:
        status === "ABSENT"
          ? `Presensi selfie ditolak verifikasi AI (${aiResult.reason || "silakan ulangi"}).`
          : `Presensi selfie${record.kelas?.nama ? ` untuk ${record.kelas.nama}` : ""} tercatat dengan status ${status === "LATE" ? "Terlambat" : "Hadir"}.`,
      type: "SISTEM",
      roomLocation: geoResult.ruangan || null,
    }).catch((err) => console.error("[NOTIFICATION] check-in trigger error:", err));

    return res.status(201).json({
      success: true,
      message: geoResult.isValid && aiResult.verdict === "VERIFIED"
        ? "Presensi berhasil diverifikasi dan dicatat!"
        : "Presensi dicatat dengan catatan verifikasi.",
      data: formatRecord(record),
      verification: {
        location: { ...geoResult, isMocked: false, accuracy: metadata.flags.accuracy },
        ai: aiResult,
      },
    });
  } catch (err) {
    console.error("[ATTENDANCE] Check-in error:", err);
    return res.status(500).json({ success: false, message: "Gagal memproses presensi: " + err.message });
  }
});

// Semua route di bawah ini membutuhkan autentikasi Dosen/Admin
router.use(authenticate);

// ─── Helper: format attendance record untuk response ──────────────────────────
function formatRecord(record) {
  return {
    id: record.id,
    mahasiswaId: record.mahasiswaId,
    kelasId: record.kelasId || null,
    kelas: record.kelas ? { id: record.kelas.id, kode: record.kelas.kode, nama: record.kelas.nama } : null,
    nim: record.mahasiswa?.nim,
    name: record.mahasiswa?.name,
    jurusan: record.mahasiswa?.jurusan,
    semester: record.mahasiswa?.semester,
    date: record.date,
    checkIn: record.checkIn,
    checkOut: record.checkOut,
    status: record.status,
    pertemuanKe: record.pertemuanKe || null,
    notes: record.notes,
    photo: record.photo ?? null,
    hasPhoto: record.hasPhoto ?? Boolean(record.photo),
    latitude: record.latitude,
    longitude: record.longitude,
    distance: record.distance,
    isLocationValid: record.isLocationValid,
    aiVerification: record.aiVerification,
  };
}

// â”€â”€â”€ GET /api/attendance/stats â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Harus didefinisikan SEBELUM /:id agar tidak terjadi konflik routing
router.get("/stats", async (req, res) => {
  const dateParam = req.query.date;
  const todayWIB = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
  const targetDateStr = (dateParam && dateParam !== "undefined") ? dateParam : todayWIB;
  const targetDate = new Date(`${targetDateStr}T00:00:00.000Z`);

  try {
    const [totalMahasiswa, statusCounts] = await Promise.all([
      prisma.mahasiswa.count(),
      prisma.attendance.groupBy({
        by: ["status"],
        where: {
          date: targetDate,
        },
        _count: { status: true },
      }),
    ]);

    const counts = { PRESENT: 0, LATE: 0, ABSENT: 0, IZIN: 0 };
    statusCounts.forEach((s) => {
      counts[s.status] = s._count.status;
    });

    return res.json({
      success: true,
      data: {
        date: targetDateStr,
        total: totalMahasiswa,
        present: counts.PRESENT,
        late: counts.LATE,
        absent: counts.ABSENT,
        izin: counts.IZIN,
        notRecorded: totalMahasiswa - counts.PRESENT - counts.LATE - counts.ABSENT - counts.IZIN,
      },
    });
  } catch (err) {
    console.error("[ATTENDANCE] GET /stats error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── GET /api/attendance ───────────────────────────────────────────────────────
// Query: ?date=2026-09-07&startDate=...&endDate=...&status=PRESENT&search=budi&kelasId=...
//        ?mahasiswaId=<id>&all=true — riwayat absensi satu mahasiswa.
router.get("/", async (req, res) => {
  const {
    date, startDate, endDate, status, search, kelasId, mahasiswaId, all, page = 1, limit = 50,
  } = req.query;

  const skip = (parseInt(page) - 1) * parseInt(limit);

  // Bersihkan search dari string undefined / spasi kosong
  const cleanSearch = (search && search !== "undefined" && search.trim() !== "")
    ? search.trim()
    : undefined;

  // Build date filter (timezone-aware WIB)
  let dateFilter = {};
  if (all === "true" || all === true) {
    // Ambil semua data tanpa filter tanggal (untuk riwayat kehadiran dosen / statistik)
    dateFilter = {};
  } else if (date && date !== "undefined") {
    dateFilter = { date: new Date(`${date}T00:00:00.000Z`) };
  } else if (startDate && endDate && startDate !== "undefined" && endDate !== "undefined") {
    dateFilter = {
      date: {
        gte: new Date(`${startDate}T00:00:00.000Z`),
        lte: new Date(`${endDate}T00:00:00.000Z`),
      },
    };
  } else {
    // Default: hari ini (WIB)
    const todayWIB = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    dateFilter = { date: new Date(`${todayWIB}T00:00:00.000Z`) };
  }

  try {
    const where = {
      ...dateFilter,
      ...(status ? { status } : {}),
      ...(kelasId && kelasId !== "undefined" ? { kelasId } : {}),
      ...(mahasiswaId && mahasiswaId !== "undefined" ? { mahasiswaId: String(mahasiswaId) } : {}),
      ...(cleanSearch
        ? {
            mahasiswa: {
              OR: [
                { name: { contains: cleanSearch } },
                { nim: { contains: cleanSearch } },
              ],
            },
          }
        : {}),
    };

    const [records, total] = await Promise.all([
      prisma.attendance.findMany({
        where,
        select: {
          id: true,
          mahasiswaId: true,
          kelasId: true,
          date: true,
          checkIn: true,
          checkOut: true,
          status: true,
          pertemuanKe: true,
          notes: true,
          hasPhoto: true,
          latitude: true,
          longitude: true,
          distance: true,
          isLocationValid: true,
          aiVerification: true,
          mahasiswa: { select: { nim: true, name: true, jurusan: true, semester: true } },
          kelas: { select: { id: true, kode: true, nama: true } },
        },
        orderBy: [{ date: "desc" }, { checkIn: "desc" }, { createdAt: "desc" }],
        skip,
        take: parseInt(limit),
      }),
      prisma.attendance.count({
        where,
      }),
    ]);

    return res.json({
      success: true,
      data: records.map(formatRecord),
      pagination: { total, page: parseInt(page), limit: parseInt(limit) },
    });
  } catch (err) {
    console.error("[ATTENDANCE] GET / error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── POST /api/attendance ─────────────────────────────────────────────────────
const createValidation = [
  body("mahasiswaId").notEmpty().withMessage("mahasiswaId wajib diisi"),
  body("date").isISO8601().withMessage("Format tanggal tidak valid (YYYY-MM-DD)"),
  body("status")
    .isIn(["PRESENT", "LATE", "ABSENT", "IZIN", "SAKIT"])
    .withMessage("Status harus PRESENT, LATE, ABSENT, IZIN, atau SAKIT"),
  body("kelasId").optional({ nullable: true }).isString(),
  body("pertemuanKe").optional({ nullable: true }).isInt(),
  body("checkIn").optional().isISO8601(),
  body("checkOut").optional().isISO8601(),
];

router.post("/", createValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { mahasiswaId, date, checkIn, checkOut, status, notes, kelasId, pertemuanKe } = req.body;

  if (req.user.role === "MAHASISWA") {
    if (mahasiswaId !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: "Anda hanya dapat mencatat pengajuan untuk akun Anda sendiri.",
      });
    }
    if (!["IZIN", "SAKIT"].includes(status)) {
      return res.status(403).json({
        success: false,
        message: "Mahasiswa hanya dapat mengajukan status IZIN atau SAKIT melalui endpoint ini.",
      });
    }
  }

  try {
    let resolvedKelasId = null;
    if (kelasId && kelasId !== "global") {
      const kelasExists = await prisma.kelas.findUnique({
        where: { id: String(kelasId) },
        select: { id: true },
      });
      if (!kelasExists) {
        return res.status(404).json({ success: false, message: "Kelas tidak ditemukan." });
      }
      resolvedKelasId = kelasExists.id;
    }

    const dateStr = String(date).slice(0, 10);
    const targetDate = new Date(`${dateStr}T00:00:00.000Z`);
    const parsedPertemuan = pertemuanKe ? parseInt(pertemuanKe, 10) : null;

    const existing = await prisma.attendance.findFirst({
      where: {
        mahasiswaId,
        date: targetDate,
        kelasId: resolvedKelasId,
      },
    });

    let record;
    if (existing) {
      record = await prisma.attendance.update({
        where: { id: existing.id },
        data: {
          ...(checkIn !== undefined && { checkIn: checkIn ? new Date(checkIn) : null }),
          ...(checkOut !== undefined && { checkOut: checkOut ? new Date(checkOut) : null }),
          ...(parsedPertemuan !== null && { pertemuanKe: parsedPertemuan }),
          status,
          notes,
        },
        include: {
          mahasiswa: { select: { nim: true, name: true, jurusan: true, semester: true } },
          kelas: { select: { id: true, kode: true, nama: true } },
        },
      });
    } else {
      record = await prisma.attendance.create({
        data: {
          mahasiswaId,
          kelasId: resolvedKelasId,
          pertemuanKe: parsedPertemuan,
          date: targetDate,
          checkIn: checkIn ? new Date(checkIn) : null,
          checkOut: checkOut ? new Date(checkOut) : null,
          status,
          notes: notes || null,
        },
        include: {
          mahasiswa: { select: { nim: true, name: true, jurusan: true, semester: true } },
          kelas: { select: { id: true, kode: true, nama: true } },
        },
      });
    }

    if (status === "IZIN" || status === "SAKIT") {
      createStudentNotification({
        mahasiswaId,
        kelasId: resolvedKelasId,
        sender: "Sistem",
        title: `Pengajuan ${status === "SAKIT" ? "Sakit" : "Izin"} Diterima`,
        categoryTag: "PENGAJUAN IZIN",
        body: `Permohonan ${status === "SAKIT" ? "sakit" : "izin"}${record.kelas?.nama ? ` untuk ${record.kelas.nama}` : ""} tanggal ${dateStr} telah dicatat${notes ? `: ${notes}` : "."}`,
        type: "SISTEM",
      }).catch((err) => console.error("[NOTIFICATION] izin trigger error:", err));
    }

    return res.status(201).json({
      success: true,
      message: "Kehadiran berhasil dicatat.",
      data: formatRecord(record),
    });
  } catch (err) {
    console.error("[ATTENDANCE] POST / error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// â”€â”€â”€ PUT /api/attendance/:id â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.put("/:id", async (req, res) => {
  const { checkIn, checkOut, status, notes } = req.body;

  try {
    const record = await prisma.attendance.update({
      where: { id: req.params.id },
      data: {
        ...(checkIn !== undefined && { checkIn: checkIn ? new Date(checkIn) : null }),
        ...(checkOut !== undefined && { checkOut: checkOut ? new Date(checkOut) : null }),
        ...(status && { status }),
        ...(notes !== undefined && { notes }),
      },
      include: {
        mahasiswa: { select: { nim: true, name: true, jurusan: true, semester: true } },
      },
    });

    return res.json({
      success: true,
      message: "Kehadiran berhasil diperbarui.",
      data: formatRecord(record),
    });
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ success: false, message: "Record tidak ditemukan." });
    }
    console.error("[ATTENDANCE] PUT /:id error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// â”€â”€â”€ DELETE /api/attendance/:id â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.delete("/:id", async (req, res) => {
  try {
    await prisma.attendance.delete({ where: { id: req.params.id } });
    return res.json({ success: true, message: "Record kehadiran dihapus." });
  } catch (err) {
    if (err.code === "P2025") {
      return res.status(404).json({ success: false, message: "Record tidak ditemukan." });
    }
    console.error("[ATTENDANCE] DELETE /:id error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ABSENSI BERBASIS KELAS
// ═══════════════════════════════════════════════════════════════════════════════

// ─── GET /api/attendance/kelas/:kelasId ───────────────────────────────────────
// Dosen melihat daftar seluruh mahasiswa di kelas beserta status absensi untuk tanggal/pertemuan
router.get("/kelas/:kelasId", async (req, res) => {
  const { kelasId } = req.params;
  const { date, pertemuanKe } = req.query;

  try {
    const kelas = await prisma.kelas.findUnique({
      where: { id: kelasId },
      include: {
        dosen: { select: { id: true, username: true, email: true } },
        jadwals: true,
      },
    });

    if (!kelas) {
      return res.status(404).json({ success: false, message: "Kelas tidak ditemukan." });
    }

    if (req.user.role !== "ADMIN" && kelas.dosenId !== req.user.id) {
      return res.status(403).json({ success: false, message: "Anda tidak memiliki hak akses ke kelas ini." });
    }

    // Tentukan tanggal target (WIB)
    const todayWIB = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    const targetDateStr = date && date !== "undefined" ? date : todayWIB;
    const targetDate = new Date(`${targetDateStr}T00:00:00.000Z`);

    // 1. Ambil semua mahasiswa yang terdaftar di kelas
    const enrolledMembers = await prisma.kelasMahasiswa.findMany({
      where: { kelasId },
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

    // 2. Ambil catatan kehadiran untuk kelas dan tanggal (atau pertemuanKe)
    const attendanceFilter = {
      kelasId,
      ...(pertemuanKe ? { pertemuanKe: parseInt(pertemuanKe) } : { date: targetDate }),
    };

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
        hasPhoto: true,
      },
    });

    const attendanceMap = new Map();
    attendances.forEach((att) => {
      attendanceMap.set(att.mahasiswaId, att);
    });

    // 3. Gabungkan seluruh anggota dengan catatan kehadirannya
    const roster = enrolledMembers.map((em) => {
      const att = attendanceMap.get(em.mahasiswa.id);
      return {
        mahasiswaId: em.mahasiswa.id,
        nim: em.mahasiswa.nim,
        name: em.mahasiswa.name,
        jurusan: em.mahasiswa.jurusan,
        semester: em.mahasiswa.semester,
        attendanceId: att ? att.id : null,
        status: att ? att.status : "NOT_RECORDED",
        checkIn: att ? att.checkIn : null,
        checkOut: att ? att.checkOut : null,
        notes: att ? att.notes : null,
        photo: null,
        hasPhoto: Boolean(att?.hasPhoto),
        latitude: att ? att.latitude : null,
        longitude: att ? att.longitude : null,
        distance: att ? att.distance : null,
        isLocationValid: att ? att.isLocationValid : false,
        pertemuanKe: att ? att.pertemuanKe : (pertemuanKe ? parseInt(pertemuanKe) : null),
      };
    });

    const stats = {
      totalEnrolled: roster.length,
      present: roster.filter((r) => r.status === "PRESENT").length,
      late: roster.filter((r) => r.status === "LATE").length,
      absent: roster.filter((r) => r.status === "ABSENT").length,
      izin: roster.filter((r) => r.status === "IZIN").length,
      sakit: roster.filter((r) => r.status === "SAKIT").length,
      notRecorded: roster.filter((r) => r.status === "NOT_RECORDED").length,
    };

    return res.json({
      success: true,
      kelas: {
        id: kelas.id,
        kode: kelas.kode,
        nama: kelas.nama,
        dosen: kelas.dosen,
        jadwals: kelas.jadwals,
      },
      filter: {
        date: targetDateStr,
        pertemuanKe: pertemuanKe ? parseInt(pertemuanKe) : null,
      },
      stats,
      students: roster,
      data: roster,
    });
  } catch (err) {
    console.error("[ATTENDANCE] GET /kelas/:kelasId error:", err);
    return res.status(500).json({ success: false, message: "Gagal memuat absensi kelas: " + err.message });
  }
});

// ─── POST /api/attendance/kelas/:kelasId/record ───────────────────────────────
// Dosen mencatat / mengupdate absensi mahasiswa di kelas (mendukung input batch satu kelas)
router.post("/kelas/:kelasId/record", async (req, res) => {
  const { kelasId } = req.params;
  const { date, pertemuanKe, records, mahasiswaId, status, notes } = req.body;

  try {
    const kelas = await prisma.kelas.findUnique({
      where: { id: kelasId },
    });

    if (!kelas) {
      return res.status(404).json({ success: false, message: "Kelas tidak ditemukan." });
    }

    if (req.user.role !== "ADMIN" && kelas.dosenId !== req.user.id) {
      return res.status(403).json({ success: false, message: "Anda tidak memiliki hak akses ke kelas ini." });
    }

    const todayWIB = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
    const targetDateStr = date && date !== "undefined" ? date : todayWIB;
    const targetDate = new Date(`${targetDateStr}T00:00:00.000Z`);
    const targetPertemuan = pertemuanKe ? parseInt(pertemuanKe) : null;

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
      if (!item.mahasiswaId) continue;
      const attStatus = validStatuses.includes(item.status) ? item.status : "PRESENT";

      const existing = await prisma.attendance.findFirst({
        where: {
          mahasiswaId: item.mahasiswaId,
          kelasId,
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
          include: {
            mahasiswa: { select: { nim: true, name: true } },
          },
        });
        results.push(updated);
      } else {
        const created = await prisma.attendance.create({
          data: {
            mahasiswaId: item.mahasiswaId,
            kelasId,
            pertemuanKe: targetPertemuan,
            date: targetDate,
            status: attStatus,
            checkIn: attStatus === "PRESENT" || attStatus === "LATE" ? now : null,
            notes: item.notes || null,
          },
          include: {
            mahasiswa: { select: { nim: true, name: true } },
          },
        });
        results.push(created);
      }
    }

    for (const r of results) {
      createStudentNotification({
        mahasiswaId: r.mahasiswaId,
        kelasId,
        sender: req.user.username || "Dosen",
        title: `Status Kehadiran ${kelas.nama} Diperbarui`,
        categoryTag: `${kelas.nama} • Rekap Dosen`,
        body: `Dosen mencatat status kehadiran Anda menjadi ${r.status}${r.notes ? ` (${r.notes})` : ""}.`,
        type: "DOSEN",
      }).catch((err) => console.error("[NOTIFICATION] kelas record trigger error:", err));
    }

    return res.json({
      success: true,
      message: `Berhasil mencatat absensi ${results.length} mahasiswa untuk kelas ${kelas.nama}.`,
      totalProcessed: results.length,
      data: results.map((r) => ({
        id: r.id,
        mahasiswaId: r.mahasiswaId,
        nim: r.mahasiswa?.nim,
        name: r.mahasiswa?.name,
        status: r.status,
        pertemuanKe: r.pertemuanKe,
        notes: r.notes,
      })),
    });
  } catch (err) {
    console.error("[ATTENDANCE] POST /kelas/:kelasId/record error:", err);
    return res.status(500).json({ success: false, message: "Gagal mencatat absensi kelas: " + err.message });
  }
});

module.exports = router;

