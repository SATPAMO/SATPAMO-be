const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { body, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate } = require("../middleware/auth");
const { sendActivationEmail, sendVerificationEmail } = require("../services/email.service");
const rateLimit = require("../lib/rateLimit");
const {
  normalizeEmail,
  isActivated,
  maskEmail,
  maskName,
  createVerifyEmailToken,
  buildVerifyEmailUrl,
  TOKEN_TYPE_VERIFY_EMAIL,
} = require("../lib/activation");

const router = express.Router();

// ─── Validation rules ────────────────────────────────────────────────────────

const registerValidation = [
  body("username")
    .trim()
    .isLength({ min: 3, max: 30 })
    .withMessage("Username harus 3-30 karakter")
    .matches(/^[a-zA-Z0-9_]+$/)
    .withMessage("Username hanya boleh huruf, angka, dan underscore"),
  body("email")
    .isEmail()
    .normalizeEmail()
    .withMessage("Format email tidak valid"),
  body("password")
    .isLength({ min: 6 })
    .withMessage("Password minimal 6 karakter"),
];

const loginValidation = [
  body("identifier")
    .optional()
    .trim()
    .isLength({ min: 3, max: 60 })
    .withMessage("Email/NIM harus 3-60 karakter"),
  body("email").optional().isEmail().normalizeEmail().withMessage("Format email tidak valid"),
  body("password").notEmpty().withMessage("Password tidak boleh kosong"),
];

// Rate limit: 10 percobaan aktivasi per 15 menit, per NIM maupun per IP.
const ACTIVATION_MAX_ATTEMPTS = 10;
const ACTIVATION_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_MAX_ATTEMPTS = 20;
const VERIFY_WINDOW_MS = 15 * 60 * 1000;

function tooManyAttempts(res, retryAfterMs) {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60000));
  return res.status(429).json({
    success: false,
    message: `Terlalu banyak percobaan. Coba lagi dalam ${minutes} menit.`,
    retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
  });
}

// ─── Helper: generate JWT ────────────────────────────────────────────────────

function signToken(dosen) {
  return jwt.sign(
    { id: dosen.id, username: dosen.username, email: dosen.email, role: dosen.role },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "7d" }
  );
}

function signMahasiswaToken(mahasiswa) {
  return jwt.sign(
    { id: mahasiswa.id, nim: mahasiswa.nim, email: mahasiswa.email, role: "MAHASISWA" },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "7d" }
  );
}

// ─── POST /api/auth/register ─────────────────────────────────────────────────
router.post("/register", registerValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { username, email, password, role } = req.body;

  try {
    // Cek duplikat
    const existing = await prisma.dosen.findFirst({
      where: { OR: [{ email }, { username }] },
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: existing.email === email
          ? "Email sudah terdaftar."
          : "Username sudah digunakan.",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    const dosen = await prisma.dosen.create({
      data: {
        username,
        email,
        password: hashedPassword,
        role: role === "ADMIN" ? "ADMIN" : "DOSEN",
      },
      select: { id: true, username: true, email: true, role: true, createdAt: true },
    });

    const token = signToken(dosen);

    return res.status(201).json({
      success: true,
      message: "Akun berhasil dibuat.",
      data: { dosen, token },
    });
  } catch (err) {
    console.error("[AUTH] Register error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── POST /api/auth/request-activation ────────────────────────────────────────
// Mahasiswa meminta pengiriman link aktivasi akun ke Gmail terdaftar
router.post(
  "/request-activation",
  [
    body("nim").trim().notEmpty().withMessage("NIM wajib diisi"),
    body("email").optional().isEmail().normalizeEmail().withMessage("Format email tidak valid"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { nim, email } = req.body;

    try {
      const cleanNim = nim.trim();
      const mahasiswa = await prisma.mahasiswa.findUnique({
        where: { nim: cleanNim },
      });

      if (!mahasiswa) {
        return res.status(404).json({
          success: false,
          message: `NIM ${cleanNim} belum terdaftar di database akademik. Pastikan dosen telah mengimpor data kelas Anda.`,
        });
      }

      // Cek apakah akun sudah aktif (sudah punya password)
      if (isActivated(mahasiswa)) {
        return res.status(400).json({
          success: false,
          message: "Akun dengan NIM ini sudah aktif. Silakan langsung login.",
        });
      }

      let targetEmail = mahasiswa.email;

      // Jika email belum ada di database tetapi mahasiswa menyediakannya di request
      if (!targetEmail) {
        if (!email) {
          return res.status(400).json({
            success: false,
            message: "Mahasiswa belum memiliki email terdaftar di sistem. Harap sertakan email aktif Anda.",
          });
        }

        const normalized = normalizeEmail(email);
        if (!normalized.ok) {
          return res.status(400).json({ success: false, message: normalized.reason });
        }

        // Cek apakah email sudah digunakan mahasiswa lain
        const existingEmail = await prisma.mahasiswa.findFirst({
          where: { email: normalized.email, NOT: { nim: cleanNim } },
        });

        if (existingEmail) {
          return res.status(409).json({
            success: false,
            message: "Email ini sudah digunakan oleh mahasiswa lain.",
          });
        }

        const dosenOwner = await prisma.dosen.findFirst({
          where: { email: normalized.email },
          select: { username: true },
        });
        if (dosenOwner) {
          return res.status(409).json({
            success: false,
            message: "Email ini sudah terpakai sebagai akun dosen/admin. Gunakan email lain.",
          });
        }

        await prisma.mahasiswa.update({
          where: { nim: cleanNim },
          data: { email: normalized.email },
        });

        targetEmail = normalized.email;
      }

      // Generate token aktivasi berjangka 24 jam
      const activationToken = jwt.sign(
        {
          mahasiswaId: mahasiswa.id,
          nim: mahasiswa.nim,
          email: targetEmail,
          type: "ACCOUNT_ACTIVATION",
        },
        process.env.JWT_SECRET,
        { expiresIn: "24h" }
      );

      const clientAppUrl = (process.env.CLIENT_APP_URL || "http://localhost:5173").replace(/\/$/, "");
      const activationUrl = `${clientAppUrl}/aktivasi?token=${activationToken}`;

      // Kirim email aktivasi
      const emailResult = await sendActivationEmail({
        to: targetEmail,
        name: mahasiswa.name,
        nim: mahasiswa.nim,
        activationUrl,
      });

      return res.json({
        success: true,
        message: `Tautan aktivasi telah dikirim ke alamat email ${maskEmail(targetEmail)}. Silakan periksa kotak masuk atau spam.`,
        data: {
          nim: mahasiswa.nim,
          email: maskEmail(targetEmail),
          expiresIn: "24 jam",
          ...(emailResult.devMode ? { devMode: true, devActivationUrl: emailResult.activationUrl } : {}),
        },
      });
    } catch (err) {
      console.error("[AUTH] Request activation error:", err);
      return res.status(500).json({
        success: false,
        message: "Gagal mengirim email aktivasi: " + err.message,
      });
    }
  }
);

// ─── POST /api/auth/verify-activation-token ───────────────────────────────────
// Memvalidasi token aktivasi sebelum mahasiswa membuat password baru
router.post(
  "/verify-activation-token",
  [body("token").notEmpty().withMessage("Token aktivasi wajib disertakan")],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { token } = req.body;

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      if (decoded.type !== "ACCOUNT_ACTIVATION" || !decoded.mahasiswaId) {
        return res.status(400).json({
          success: false,
          message: "Tipe token tidak valid untuk aktivasi akun.",
        });
      }

      const mahasiswa = await prisma.mahasiswa.findUnique({
        where: { id: decoded.mahasiswaId },
        select: {
          id: true,
          nim: true,
          name: true,
          email: true,
          jurusan: true,
          semester: true,
          password: true,
        },
      });

      if (!mahasiswa) {
        return res.status(404).json({
          success: false,
          message: "Data mahasiswa tidak ditemukan.",
        });
      }

      if (mahasiswa.password && mahasiswa.password.trim() !== "") {
        return res.status(400).json({
          success: false,
          message: "Akun ini sudah pernah diaktivasi sebelumnya. Silakan langsung login.",
        });
      }

      const { password: _, ...mahasiswaSafe } = mahasiswa;

      return res.json({
        success: true,
        message: "Token aktivasi valid.",
        data: mahasiswaSafe,
      });
    } catch (err) {
      if (err.name === "TokenExpiredError") {
        return res.status(400).json({
          success: false,
          message: "Tautan aktivasi telah kedaluwarsa (lebih dari 24 jam). Silakan minta tautan baru.",
        });
      }
      return res.status(400).json({
        success: false,
        message: "Tautan aktivasi tidak valid atau telah dimodifikasi.",
      });
    }
  }
);

// ─── POST /api/auth/activate ──────────────────────────────────────────────────
// Menyimpan password baru dan mengaktifkan akun mahasiswa
router.post(
  "/activate",
  [
    body("token").notEmpty().withMessage("Token aktivasi wajib disertakan"),
    body("password").isLength({ min: 6 }).withMessage("Password minimal 6 karakter"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { token, password } = req.body;

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      if (decoded.type !== "ACCOUNT_ACTIVATION" || !decoded.mahasiswaId) {
        return res.status(400).json({
          success: false,
          message: "Tipe token tidak valid untuk aktivasi akun.",
        });
      }

      const mahasiswa = await prisma.mahasiswa.findUnique({
        where: { id: decoded.mahasiswaId },
      });

      if (!mahasiswa) {
        return res.status(404).json({
          success: false,
          message: "Data mahasiswa tidak ditemukan.",
        });
      }

      if (mahasiswa.password && mahasiswa.password.trim() !== "") {
        return res.status(400).json({
          success: false,
          message: "Akun ini sudah aktif. Silakan langsung login.",
        });
      }

      const hashedPassword = await bcrypt.hash(password, 12);

      const updatedMahasiswa = await prisma.mahasiswa.update({
        where: { id: mahasiswa.id },
        data: { password: hashedPassword },
        select: {
          id: true,
          nim: true,
          name: true,
          email: true,
          jurusan: true,
          semester: true,
          createdAt: true,
        },
      });

      const loginToken = signMahasiswaToken(updatedMahasiswa);

      return res.status(200).json({
        success: true,
        message: "Aktivasi berhasil! Akun Anda kini aktif.",
        data: {
          mahasiswa: updatedMahasiswa,
          token: loginToken,
        },
      });
    } catch (err) {
      if (err.name === "TokenExpiredError") {
        return res.status(400).json({
          success: false,
          message: "Tautan aktivasi telah kedaluwarsa. Silakan minta tautan baru.",
        });
      }
      console.error("[AUTH] Activate error:", err);
      return res.status(400).json({
        success: false,
        message: "Tautan aktivasi tidak valid: " + err.message,
      });
    }
  }
);

// Aktivasi akun mahasiswa: validasi NIM & Nama dengan database master,
// lalu mahasiswa mengisi email pribadi + password sendiri.
// ─── POST /api/auth/check-nim ─────────────────────────────────────────────────
// Langkah 1 aktivasi: verifikasi NIM ada di database akademik.
router.post(
  "/check-nim",
  [
    body("nim").trim().notEmpty().withMessage("NIM wajib diisi"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const nim = String(req.body.nim).trim();
    const limiter = rateLimit.hit(
      `check-nim:${nim}:${req.ip}`,
      ACTIVATION_MAX_ATTEMPTS,
      ACTIVATION_WINDOW_MS
    );
    if (!limiter.allowed) return tooManyAttempts(res, limiter.retryAfterMs);

    try {
      const mahasiswa = await prisma.mahasiswa.findUnique({
        where: { nim },
        select: { nim: true, name: true, email: true, password: true },
      });

      if (!mahasiswa) {
        return res.status(404).json({
          success: false,
          message: `NIM ${nim} belum terdaftar di database akademik. Silakan hubungi dosen/admin.`,
        });
      }

      if (isActivated(mahasiswa)) {
        return res.status(409).json({
          success: false,
          code: "ALREADY_ACTIVATED",
          message: "Akun dengan NIM ini sudah aktif. Silakan langsung login.",
        });
      }

      return res.json({
        success: true,
        message: "NIM ditemukan.",
        data: {
          nim: mahasiswa.nim,
          maskedName: maskName(mahasiswa.name),
          emailRegistered: Boolean(mahasiswa.email),
          maskedEmail: mahasiswa.email ? maskEmail(mahasiswa.email) : null,
        },
      });
    } catch (err) {
      console.error("[AUTH] Check-nim error:", err);
      return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
    }
  }
);

// ─── POST /api/auth/register-mahasiswa ───────────────────────────────────────
// Langkah 2 aktivasi: cocokkan nama, klaim email pribadi, buat password.
router.post("/register-mahasiswa", async (req, res) => {
  const { nim, name, email, password } = req.body;

  if (!nim || !name || !password) {
    return res.status(400).json({
      success: false,
      message: "NIM, Nama Lengkap, dan Password wajib diisi.",
    });
  }

  const normalized = normalizeEmail(email);
  if (!normalized.ok) {
    return res.status(400).json({ success: false, message: normalized.reason });
  }

  if (password.length < 6) {
    return res.status(400).json({
      success: false,
      message: "Password minimal 6 karakter.",
    });
  }

  const cleanNim = String(nim).trim();
  const limiter = rateLimit.hit(
    `activate:${cleanNim}:${req.ip}`,
    ACTIVATION_MAX_ATTEMPTS,
    ACTIVATION_WINDOW_MS
  );
  if (!limiter.allowed) return tooManyAttempts(res, limiter.retryAfterMs);

  try {
    // 1. Cari mahasiswa berdasarkan NIM
    const mahasiswa = await prisma.mahasiswa.findUnique({
      where: { nim: cleanNim },
    });

    if (!mahasiswa) {
      return res.status(404).json({
        success: false,
        message: `NIM ${nim} belum terdaftar di database akademik. Silakan hubungi dosen/admin.`,
      });
    }

    // 2. Cocokkan nama (case-insensitive & whitespace-trimmed)
    const nameFromDb = mahasiswa.name.trim().toLowerCase();
    const nameFromReq = name.trim().toLowerCase();
    if (nameFromDb !== nameFromReq) {
      return res.status(400).json({
        success: false,
        message: `Nama lengkap tidak sesuai dengan data resmi NIM ${nim}. Harap periksa kembali ejaan nama Anda.`,
      });
    }

    // 3. Cek apakah akun sudah aktif
    if (isActivated(mahasiswa)) {
      return res.status(409).json({
        success: false,
        code: "ALREADY_ACTIVATED",
        message: "Akun dengan NIM ini sudah pernah diaktivasi. Silakan langsung login.",
      });
    }

    // 4. Email tidak boleh dipakai mahasiswa lain
    const emailOwner = await prisma.mahasiswa.findFirst({
      where: { email: normalized.email, NOT: { nim: cleanNim } },
      select: { nim: true },
    });
    if (emailOwner) {
      return res.status(409).json({
        success: false,
        message: "Email sudah digunakan oleh mahasiswa lain. Gunakan email pribadi Anda yang lain.",
      });
    }

    // 5. Email tidak boleh menabrak email akun Dosen/Admin (login mengecek mahasiswa dulu)
    const dosenOwner = await prisma.dosen.findFirst({
      where: { email: normalized.email },
      select: { username: true },
    });
    if (dosenOwner) {
      return res.status(409).json({
        success: false,
        message: "Email ini sudah terpakai sebagai akun dosen/admin. Gunakan email lain.",
      });
    }

    // 6. Hash password & klaim akun secara atomik (hanya jika masih belum berpassword)
    const hashedPassword = await bcrypt.hash(password, 12);

    const claimed = await prisma.mahasiswa.updateMany({
      where: { nim: cleanNim, password: "" },
      data: {
        password: hashedPassword,
        email: normalized.email,
        emailVerifiedAt: null,
      },
    });

    if (claimed.count === 0) {
      return res.status(409).json({
        success: false,
        code: "ALREADY_ACTIVATED",
        message: "Akun ini baru saja diaktivasi. Silakan langsung login.",
      });
    }

    const updatedMahasiswa = await prisma.mahasiswa.findUnique({
      where: { nim: cleanNim },
      select: {
        id: true,
        nim: true,
        name: true,
        email: true,
        jurusan: true,
        semester: true,
        createdAt: true,
      },
    });

    // 7. Kirim email verifikasi kepemilikan inbox (non-blocking)
    let emailVerification = "sent";
    try {
      const verifyToken = createVerifyEmailToken(updatedMahasiswa);
      await sendVerificationEmail({
        to: normalized.email,
        name: updatedMahasiswa.name,
        nim: updatedMahasiswa.nim,
        verifyUrl: buildVerifyEmailUrl(verifyToken),
      });
    } catch (mailErr) {
      emailVerification = "failed";
      console.warn("[AUTH] Gagal mengirim email verifikasi:", mailErr.message);
    }

    const token = signMahasiswaToken(updatedMahasiswa);

    return res.status(200).json({
      success: true,
      message:
        emailVerification === "sent"
          ? "Akun berhasil diaktivasi. Cek email Anda untuk verifikasi."
          : "Akun berhasil diaktivasi, namun email verifikasi gagal dikirim.",
      data: {
        mahasiswa: updatedMahasiswa,
        token,
        emailVerification,
      },
    });
  } catch (err) {
    console.error("[AUTH] Register-mahasiswa error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── POST /api/auth/verify-email ─────────────────────────────────────────────
// Menandai email mahasiswa sudah terverifikasi (dipakai untuk reset password kelak).
router.post(
  "/verify-email",
  [body("token").notEmpty().withMessage("Token verifikasi wajib disertakan")],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const limiter = rateLimit.hit(`verify-email:${req.ip}`, VERIFY_MAX_ATTEMPTS, VERIFY_WINDOW_MS);
    if (!limiter.allowed) return tooManyAttempts(res, limiter.retryAfterMs);

    try {
      const decoded = jwt.verify(req.body.token, process.env.JWT_SECRET);

      if (decoded.type !== TOKEN_TYPE_VERIFY_EMAIL || !decoded.mahasiswaId) {
        return res.status(400).json({
          success: false,
          message: "Token tidak valid untuk verifikasi email.",
        });
      }

      const mahasiswa = await prisma.mahasiswa.findUnique({
        where: { id: decoded.mahasiswaId },
        select: { id: true, nim: true, name: true, email: true, emailVerifiedAt: true },
      });

      if (!mahasiswa) {
        return res.status(404).json({ success: false, message: "Data mahasiswa tidak ditemukan." });
      }

      // Token lama tetap sah 24 jam meski email sudah diganti; tolak agar tidak salah tanda.
      if (mahasiswa.email !== decoded.email) {
        return res.status(400).json({
          success: false,
          message: "Email pada tautan sudah tidak berlaku. Silakan login dan minta verifikasi ulang.",
        });
      }

      if (mahasiswa.emailVerifiedAt) {
        return res.json({
          success: true,
          message: "Email sudah terverifikasi sebelumnya.",
          data: { email: maskEmail(mahasiswa.email) },
        });
      }

      await prisma.mahasiswa.update({
        where: { id: mahasiswa.id },
        data: { emailVerifiedAt: new Date() },
      });

      return res.json({
        success: true,
        message: "Email berhasil diverifikasi.",
        data: { email: maskEmail(mahasiswa.email) },
      });
    } catch (err) {
      if (err.name === "TokenExpiredError") {
        return res.status(400).json({
          success: false,
          message: "Tautan verifikasi telah kedaluwarsa. Silakan minta verifikasi ulang.",
        });
      }
      console.error("[AUTH] Verify-email error:", err);
      return res.status(400).json({
        success: false,
        message: "Tautan verifikasi tidak valid.",
      });
    }
  }
);

// ─── POST /api/auth/login ────────────────────────────────────────────────────
// Login Mahasiswa (mobile): kirim { identifier: email ATAU nim, password }
// Login Dosen/Admin (web): kirim { email, password }
router.post("/login", loginValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { identifier, email, password } = req.body;

  try {
    const loginKey = (identifier || email || "").trim();

    // 1. Cek Mahasiswa terlebih dahulu (bisa via NIM atau Email)
    if (loginKey) {
      const mahasiswa = await prisma.mahasiswa.findFirst({
        where: {
          OR: [
            { email: loginKey.toLowerCase() },
            { nim: loginKey },
          ],
        },
      });

      if (mahasiswa && isActivated(mahasiswa)) {
        const passwordMatch = await bcrypt.compare(password, mahasiswa.password);
        if (passwordMatch) {
          const token = signMahasiswaToken(mahasiswa);
          const { password: _, ...mahasiswaSafe } = mahasiswa;

          return res.json({
            success: true,
            message: "Login berhasil.",
            data: { mahasiswa: mahasiswaSafe, token },
          });
        } else {
          return res.status(401).json({ success: false, message: "NIM/Email atau password salah." });
        }
      }

      // Mahasiswa terdaftar tapi belum pernah aktivasi: arahkan ke halaman aktivasi,
      // jangan jatuh ke pengecekan Dosen (yang akan selalu gagal).
      if (mahasiswa) {
        return res.status(403).json({
          success: false,
          code: "ACCOUNT_NOT_ACTIVATED",
          message: "Akun Anda belum diaktivasi. Silakan aktivasi akun terlebih dahulu.",
        });
      }
    }

    // 2. Cek Dosen/Admin jika bukan mahasiswa (via Email atau Username)
    const dosen = await prisma.dosen.findFirst({
      where: {
        OR: [
          { email: loginKey.toLowerCase() },
          { username: loginKey },
        ],
      },
    });

    if (dosen && dosen.password) {
      const passwordMatch = await bcrypt.compare(password, dosen.password);
      if (passwordMatch) {
        const token = signToken(dosen);
        const { password: _, ...dosenSafe } = dosen;

        return res.json({
          success: true,
          message: "Login berhasil.",
          data: { dosen: dosenSafe, token },
        });
      }
    }

    return res.status(401).json({ success: false, message: "NIM/Email atau password salah." });
  } catch (err) {
    console.error("[AUTH] Login error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── GET /api/auth/me ────────────────────────────────────────────────────────
router.get("/me", authenticate, async (req, res) => {
  try {
    if (req.user.role === "MAHASISWA") {
      const mahasiswa = await prisma.mahasiswa.findUnique({
        where: { id: req.user.id },
        select: {
          id: true,
          nim: true,
          name: true,
          email: true,
          jurusan: true,
          semester: true,
          createdAt: true,
        },
      });

      if (!mahasiswa) {
        return res.status(404).json({ success: false, message: "Akun mahasiswa tidak ditemukan." });
      }

      return res.json({ success: true, data: { mahasiswa, role: "MAHASISWA" } });
    }

    const dosen = await prisma.dosen.findUnique({
      where: { id: req.dosen.id },
      select: { id: true, username: true, email: true, role: true, createdAt: true },
    });

    if (!dosen) {
      return res.status(404).json({ success: false, message: "Akun tidak ditemukan." });
    }

    return res.json({ success: true, data: { dosen, role: dosen.role } });
  } catch (err) {
    console.error("[AUTH] Me error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

module.exports = router;
