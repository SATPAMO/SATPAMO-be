/**
 * activation.js
 * Helper bersama untuk alur aktivasi akun mahasiswa:
 * normalisasi email/username, pembentukan tautan, dan penandatanganan token.
 */

const jwt = require("jsonwebtoken");

const TOKEN_TTL = "24h";
const TOKEN_TYPE_VERIFY_EMAIL = "EMAIL_VERIFICATION";

/** Domain email kampus/dummy yang tidak boleh dipakai sebagai email pribadi. */
function getBlockedDomains() {
  const raw = process.env.MAIL_DOMAIN_BLOCKLIST || "satpamo.ac.id";
  return raw
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

/** Alamat web/mobile tempat halaman verifikasi dirender. */
function getClientUrl() {
  return (process.env.CLIENT_APP_URL || "http://localhost:5173").replace(/\/$/, "");
}

/** Akun dianggap aktif bila password sudah pernah dibuat. */
function isActivated(mahasiswa) {
  return Boolean(mahasiswa && mahasiswa.password && mahasiswa.password.trim() !== "");
}

/**
 * @param {string} email
 * @returns {{ok: true, email: string} | {ok: false, reason: string}}
 */
function normalizeEmail(email) {
  const value = String(email || "").trim().toLowerCase();
  if (!value) return { ok: false, reason: "Email wajib diisi." };

  const parts = value.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "Format email tidak valid." };
  }

  const [, domain] = parts;
  if (getBlockedDomains().includes(domain)) {
    return {
      ok: false,
      reason: `Email @${domain} bukan kotak surat aktif. Gunakan email pribadi Anda.`,
    };
  }

  return { ok: true, email: value };
}

/** Masking email untuk privasi: budi@gmail.com -> b***i@gmail.com */
function maskEmail(email) {
  if (!email || !email.includes("@")) return email;
  const [user, domain] = email.split("@");
  if (user.length <= 2) return `${user[0]}***@${domain}`;
  return `${user[0]}***${user[user.length - 1]}@${domain}`;
}

/** Masking nama: "Budi Santoso" -> "B*** S*******" */
function maskName(name) {
  const value = String(name || "").trim();
  if (!value) return value;
  return value
    .split(/\s+/)
    .map((part) => (part.length <= 1 ? part : part[0] + "*".repeat(Math.max(1, part.length - 1))))
    .join(" ");
}

function createVerifyEmailToken(mahasiswa) {
  return jwt.sign(
    {
      type: TOKEN_TYPE_VERIFY_EMAIL,
      mahasiswaId: mahasiswa.id,
      nim: mahasiswa.nim,
      email: mahasiswa.email,
    },
    process.env.JWT_SECRET,
    { expiresIn: TOKEN_TTL }
  );
}

function buildVerifyEmailUrl(token, apiBaseUrl) {
  // Tautan harus mengarah ke server yang benar-benar bisa dijangkau perangkat
  // pembaca email (HP), bukan localhost. Utamakan origin request yang dipakai
  // aplikasi saat aktivasi.
  const base = String(apiBaseUrl || process.env.PUBLIC_API_URL || "")
    .trim()
    .replace(/\/$/, "");

  if (base) return `${base}/api/auth/verify-email?token=${token}`;

  return `${getClientUrl()}/verifikasi-email?token=${token}`;
}

module.exports = {
  TOKEN_TTL,
  TOKEN_TYPE_VERIFY_EMAIL,
  getBlockedDomains,
  getClientUrl,
  isActivated,
  normalizeEmail,
  maskEmail,
  maskName,
  createVerifyEmailToken,
  buildVerifyEmailUrl,
};
