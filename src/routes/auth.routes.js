const express = require("express");
const os = require("os");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { body, validationResult } = require("express-validator");
const prisma = require("../lib/prisma");
const { authenticate } = require("../middleware/auth");
const { sendActivationEmail, sendVerificationEmail } = require("../services/email.service");
const rateLimit = require("../lib/rateLimit");
const { verifyRegistrationCode } = require("../lib/dosenRegistration");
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
  body("registrationCode")
    .trim()
    .notEmpty()
    .withMessage("Kode akses dosen wajib diisi"),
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
// Registrasi dosen dibatasi per IP agar kode akses tidak bisa ditebak beruntun.
const REGISTER_MAX_ATTEMPTS = 5;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;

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

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const VIRTUAL_IFACE = /vmware|vmnet|virtualbox|vbox|vethernet|hyper-v|docker|wsl|loopback|radmin|vpn|tailscale|zerotier|tap|tun/i;

// IP LAN laptop, dipakai saat request datang lewat 127.0.0.1 (adb reverse).
// Dengan begitu tautan di email tetap bisa dibuka dari HP tanpa kabel USB.
function detectLanAddress() {
  const candidates = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_IFACE.test(name)) continue;
    for (const address of addresses || []) {
      if (address.family !== "IPv4" || address.internal) continue;
      if (address.address.startsWith("169.254.")) continue;
      candidates.push({ address: address.address, score: /wi-?fi|wlan/i.test(name) ? 2 : 1 });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].address : null;
}

// Origin yang dipakai untuk tautan di email. Diambil dari request aktif agar
// tautan memakai alamat yang sama dengan yang dipakai aplikasi (mis. IP LAN),
// bukan localhost yang tidak bisa dibuka dari HP lain.
function requestOrigin(req) {
  const configured = String(process.env.PUBLIC_API_URL || "").trim().replace(/\/$/, "");
  if (configured) return configured;

  const hostHeader = String(req.get("host") || "").trim();
  if (!hostHeader) return null;

  const hostname = hostHeader.replace(/:\d+$/, "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) return `${req.protocol}://${hostHeader}`;

  const lan = detectLanAddress();
  if (!lan) return `${req.protocol}://${hostHeader}`;

  const port = req.socket.localPort || process.env.PORT || 3001;
  return `${req.protocol}://${lan}:${port}`;
}

async function sendStudentVerificationEmail(mahasiswa, origin) {
  if (!mahasiswa.email) return { status: "skipped" };

  try {
    const verifyToken = createVerifyEmailToken(mahasiswa);
    const result = await sendVerificationEmail({
      to: mahasiswa.email,
      name: mahasiswa.name,
      nim: mahasiswa.nim,
      verifyUrl: buildVerifyEmailUrl(verifyToken, origin),
    });

    return result.devMode
      ? { status: "dev-mode", devVerificationUrl: result.verifyUrl }
      : { status: "sent" };
  } catch (err) {
    console.warn("[AUTH] Gagal mengirim email verifikasi:", err.message);
    return { status: "failed" };
  }
}

function verificationMessage(status) {
  if (status === "sent") return "Aktivasi berhasil. Klik tautan verifikasi yang dikirim ke email Anda sebelum login.";
  if (status === "dev-mode") {
    return "Aktivasi belum dapat diselesaikan karena SMTP belum dikonfigurasi.";
  }
  if (status === "skipped") return "Aktivasi gagal karena alamat email tidak tersedia.";
  return "Aktivasi gagal mengirim email verifikasi. Silakan coba lagi.";
}

// ─── POST /api/auth/register ─────────────────────────────────────────────────
router.post("/register", registerValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, errors: errors.array() });
  }

  const { username, email, password, registrationCode } = req.body;

  try {
    // Kode akses dicek lebih dulu: tanpa kode valid, endpoint ini tidak
    // membocorkan apakah sebuah email/username sudah terdaftar.
    const code = verifyRegistrationCode(registrationCode);
    if (!code.ok) {
      if (code.reason === "closed") {
        return res.status(403).json({
          success: false,
          code: "REGISTRATION_CLOSED",
          message: "Pendaftaran dosen sedang ditutup. Hubungi admin untuk dibuatkan akun.",
        });
      }

      const limiter = rateLimit.hit(
        `register:${req.ip}`,
        REGISTER_MAX_ATTEMPTS,
        REGISTER_WINDOW_MS
      );
      if (!limiter.allowed) return tooManyAttempts(res, limiter.retryAfterMs);

      return res.status(403).json({
        success: false,
        code: "INVALID_REGISTRATION_CODE",
        message: "Kode akses dosen tidak valid. Minta kode terbaru ke admin atau dosen lain.",
      });
    }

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

    // Role selalu DOSEN: akun admin hanya dibuat lewat seed/admin.
    const dosen = await prisma.dosen.create({
      data: {
        username,
        email,
        password: hashedPassword,
        role: "DOSEN",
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

      const emailVerification = await sendStudentVerificationEmail(
        updatedMahasiswa,
        requestOrigin(req)
      );
      if (emailVerification.status === "failed" || emailVerification.status === "skipped") {
        await prisma.mahasiswa.updateMany({
          where: { id: mahasiswa.id, password: hashedPassword },
          data: { password: "", emailVerifiedAt: null },
        });
        return res.status(502).json({
          success: false,
          message: verificationMessage(emailVerification.status),
        });
      }

      return res.status(200).json({
        success: true,
        message: verificationMessage(emailVerification.status),
        data: {
          mahasiswa: updatedMahasiswa,
          emailVerification: emailVerification.status,
          ...(emailVerification.devVerificationUrl
            ? { devVerificationUrl: emailVerification.devVerificationUrl }
            : {}),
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

    const emailVerification = await sendStudentVerificationEmail(
      updatedMahasiswa,
      requestOrigin(req)
    );
    if (emailVerification.status === "failed" || emailVerification.status === "skipped") {
      await prisma.mahasiswa.updateMany({
        where: { nim: cleanNim, password: hashedPassword },
        data: { password: "", email: mahasiswa.email, emailVerifiedAt: null },
      });
      return res.status(502).json({
        success: false,
        message: verificationMessage(emailVerification.status),
      });
    }

    return res.status(200).json({
      success: true,
      message: verificationMessage(emailVerification.status),
      data: {
        mahasiswa: updatedMahasiswa,
        emailVerification: emailVerification.status,
        ...(emailVerification.devVerificationUrl
          ? { devVerificationUrl: emailVerification.devVerificationUrl }
          : {}),
      },
    });
  } catch (err) {
    console.error("[AUTH] Register-mahasiswa error:", err);
    return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
  }
});

// ─── GET /api/auth/verify-email ──────────────────────────────────────────────
// Halaman verifikasi untuk tautan di email: bisa dibuka langsung dari browser HP
// tanpa bergantung pada dev server frontend.
function renderVerifyPage({ ok, title, message, maskedEmail }) {
  const color = ok ? "#059669" : "#e11d48";
  const icon = ok ? "✓" : "!";
  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;
    background:linear-gradient(160deg,#e0f2fe,#bae6fd 40%,#0b2545);padding:24px;color:#1e293b}
  .card{width:100%;max-width:420px;background:#fff;border-radius:24px;padding:32px 28px;
    box-shadow:0 18px 40px rgba(11,37,69,.18);text-align:center}
  .badge{width:64px;height:64px;border-radius:50%;margin:0 auto 18px;display:flex;
    align-items:center;justify-content:center;font-size:32px;font-weight:700;color:#fff;background:${color}}
  h1{margin:0 0 10px;font-size:20px}
  p{margin:0;font-size:14px;line-height:1.6;color:#475569}
  .email{margin-top:14px;font-weight:600;color:#0f172a;word-break:break-all}
  .hint{margin-top:22px;padding-top:18px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b}
</style>
</head>
<body>
  <div class="card">
    <div class="badge">${icon}</div>
    <h1>${title}</h1>
    <p>${message}</p>
    ${maskedEmail ? `<p class="email">${maskedEmail}</p>` : ""}
    <div class="hint">Anda boleh menutup halaman ini dan kembali ke aplikasi SAMA untuk login.</div>
  </div>
</body>
</html>`;
}

async function verifyEmailByToken(token) {
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return {
        status: 400,
        body: {
          success: false,
          message: "Tautan verifikasi telah kedaluwarsa. Silakan minta verifikasi ulang.",
        },
      };
    }
    return { status: 400, body: { success: false, message: "Tautan verifikasi tidak valid." } };
  }

  if (decoded.type !== TOKEN_TYPE_VERIFY_EMAIL || !decoded.mahasiswaId) {
    return {
      status: 400,
      body: { success: false, message: "Token tidak valid untuk verifikasi email." },
    };
  }

  const mahasiswa = await prisma.mahasiswa.findUnique({
    where: { id: decoded.mahasiswaId },
    select: { id: true, nim: true, name: true, email: true, emailVerifiedAt: true },
  });

  if (!mahasiswa) {
    return { status: 404, body: { success: false, message: "Data mahasiswa tidak ditemukan." } };
  }

  // Token lama tetap sah 24 jam meski email sudah diganti; tolak agar tidak salah tanda.
  if (mahasiswa.email !== decoded.email) {
    return {
      status: 400,
      body: {
        success: false,
        message: "Email pada tautan sudah tidak berlaku. Silakan login dan minta verifikasi ulang.",
      },
    };
  }

  if (mahasiswa.emailVerifiedAt) {
    return {
      status: 200,
      body: {
        success: true,
        message: "Email sudah terverifikasi sebelumnya.",
        data: { email: maskEmail(mahasiswa.email) },
      },
    };
  }

  await prisma.mahasiswa.update({
    where: { id: mahasiswa.id },
    data: { emailVerifiedAt: new Date() },
  });

  return {
    status: 200,
    body: {
      success: true,
      message: "Email berhasil diverifikasi. Silakan login.",
      data: { email: maskEmail(mahasiswa.email), verified: true },
    },
  };
}

router.get("/verify-email", async (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token.trim() : "";

  if (!token) {
    return res
      .status(400)
      .type("html")
      .send(
        renderVerifyPage({
          ok: false,
          title: "Tautan Tidak Lengkap",
          message: "Token verifikasi tidak ditemukan pada tautan ini. Buka kembali tautan dari email Anda.",
        })
      );
  }

  const limiter = rateLimit.hit(`verify-email:${req.ip}`, VERIFY_MAX_ATTEMPTS, VERIFY_WINDOW_MS);
  if (!limiter.allowed) {
    return res
      .status(429)
      .type("html")
      .send(
        renderVerifyPage({
          ok: false,
          title: "Terlalu Banyak Percobaan",
          message: "Tunggu beberapa menit lalu buka kembali tautan dari email Anda.",
        })
      );
  }

  try {
    const result = await verifyEmailByToken(token);
    return res
      .status(result.status)
      .type("html")
      .send(
        renderVerifyPage({
          ok: result.body.success,
          title: result.body.success ? "Email Terverifikasi" : "Verifikasi Gagal",
          message: result.body.message,
          maskedEmail: result.body.data?.email,
        })
      );
  } catch (err) {
    console.error("[AUTH] Verify-email page error:", err);
    return res
      .status(500)
      .type("html")
      .send(
        renderVerifyPage({
          ok: false,
          title: "Terjadi Kesalahan",
          message: "Verifikasi tidak dapat diproses saat ini. Silakan coba lagi nanti.",
        })
      );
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
      const result = await verifyEmailByToken(req.body.token.trim());
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error("[AUTH] Verify-email error:", err);
      return res.status(400).json({
        success: false,
        message: "Tautan verifikasi tidak valid.",
      });
    }
  }
);

// ─── POST /api/auth/resend-verification ─────────────────────────────────────
// Kirim ulang tautan verifikasi email untuk akun yang sudah aktivasi tetapi
// belum memverifikasi emailnya (mis. tautan 24 jam kedaluwarsa).
router.post(
  "/resend-verification",
  [
    body("nim").trim().notEmpty().withMessage("NIM wajib diisi"),
    body("password").notEmpty().withMessage("Password wajib diisi"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const cleanNim = String(req.body.nim).trim();
    const limiter = rateLimit.hit(
      `resend-verify:${cleanNim}:${req.ip}`,
      ACTIVATION_MAX_ATTEMPTS,
      ACTIVATION_WINDOW_MS
    );
    if (!limiter.allowed) return tooManyAttempts(res, limiter.retryAfterMs);

    try {
      const mahasiswa = await prisma.mahasiswa.findUnique({ where: { nim: cleanNim } });

      if (!mahasiswa || !isActivated(mahasiswa)) {
        return res.status(401).json({
          success: false,
          message: "NIM atau password salah, atau akun belum diaktivasi.",
        });
      }

      // Password diminta agar tautan verifikasi tidak bisa dipicu orang lain.
      const passwordMatch = await bcrypt.compare(req.body.password, mahasiswa.password);
      if (!passwordMatch) {
        return res.status(401).json({ success: false, message: "NIM atau password salah." });
      }

      if (mahasiswa.emailVerifiedAt) {
        return res.json({
          success: true,
          message: "Email sudah terverifikasi. Silakan login.",
          data: { emailVerification: "already-verified" },
        });
      }

      const emailVerification = await sendStudentVerificationEmail(mahasiswa, requestOrigin(req));

      return res.json({
        success: true,
        message: verificationMessage(emailVerification.status),
        data: {
          email: maskEmail(mahasiswa.email),
          emailVerification: emailVerification.status,
          ...(emailVerification.devVerificationUrl
            ? { devVerificationUrl: emailVerification.devVerificationUrl }
            : {}),
        },
      });
    } catch (err) {
      console.error("[AUTH] Resend-verification error:", err);
      return res.status(500).json({ success: false, message: "Terjadi kesalahan server." });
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
          // Login baru boleh setelah email terdaftar diverifikasi lewat tautan
          // yang dikirim saat aktivasi.
          if (!mahasiswa.emailVerifiedAt) {
            return res.status(403).json({
              success: false,
              code: "EMAIL_NOT_VERIFIED",
              message:
                "Email Anda belum diverifikasi. Buka tautan verifikasi yang dikirim ke email terdaftar, lalu login kembali.",
            });
          }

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
