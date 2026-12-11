const jwt = require("jsonwebtoken");

/**
 * Middleware JWT Authentication
 * Memverifikasi token Bearer dari header Authorization
 * dan menyuntikkan data dosen ke req.dosen
 */
function authenticate(req, res, next) {
  const authHeader = req.headers["authorization"];

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      message: "Akses ditolak. Token tidak ditemukan.",
    });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.dosen = decoded; // { id, username, email, role }
    req.user  = decoded; // alias untuk kompatibilitas
    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Sesi telah berakhir. Silakan login kembali.",
      });
    }
    return res.status(401).json({
      success: false,
      message: "Token tidak valid.",
    });
  }
}

/**
 * Verifikasi token bila ada, tanpa menolak request anonim.
 * Dipakai endpoint yang perlu mengenali pemilik token (mahasiswa vs dosen)
 * tetapi tetap melayani klien anonim dengan pembatasan lain.
 */
function authenticateOptional(req, _res, next) {
  const authHeader = req.headers["authorization"];
  if (!authHeader || !authHeader.startsWith("Bearer ")) return next();

  try {
    const decoded = jwt.verify(authHeader.split(" ")[1], process.env.JWT_SECRET);
    req.dosen = decoded;
    req.user = decoded;
  } catch (_) {
    // Token tidak valid diperlakukan sebagai anonim.
  }
  next();
}

/**
 * Penjaga endpoint presensi: token wajib, dan mahasiswa hanya boleh
 * presensi atas namanya sendiri. Dosen/Admin tetap boleh mencatat untuk
 * mahasiswa lain karena portal web dipakai staf.
 */
function authenticateCheckIn(req, res, next) {
  authenticate(req, res, () => {
    const { role, id } = req.user || {};
    if (!["MAHASISWA", "DOSEN", "ADMIN"].includes(role)) {
      return res.status(403).json({
        success: false,
        message: "Akses ditolak. Peran akun tidak diizinkan melakukan presensi.",
      });
    }

    const mahasiswaId = req.body?.mahasiswaId;
    if (role === "MAHASISWA" && mahasiswaId && id !== mahasiswaId) {
      return res.status(403).json({
        success: false,
        message: "Presensi hanya dapat dilakukan untuk akun Anda sendiri.",
      });
    }

    next();
  });
}

/**
 * Middleware role-based authorization
 * Gunakan setelah authenticate()
 * Contoh: requireRole("ADMIN")
 */
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.dosen) {
      return res.status(401).json({ success: false, message: "Tidak terautentikasi." });
    }
    if (!roles.includes(req.dosen.role)) {
      return res.status(403).json({
        success: false,
        message: `Akses ditolak. Dibutuhkan role: ${roles.join(" atau ")}.`,
      });
    }
    next();
  };
}

module.exports = { authenticate, authenticateOptional, authenticateCheckIn, requireRole };
