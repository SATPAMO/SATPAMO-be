/**
 * dosenRegistration.js
 * Gerbang registrasi akun dosen. Kode akses hanya disimpan di server
 * (env) dan dibagikan manual oleh admin/dosen, bukan lewat sistem.
 */

const crypto = require("crypto");

/** Kode akses aktif. String kosong berarti registrasi dosen ditutup. */
function getRegistrationCode() {
  return String(process.env.DOSEN_REGISTRATION_CODE || "").trim();
}

function isRegistrationOpen() {
  return getRegistrationCode().length > 0;
}

/**
 * Cocokkan kode akses dari klien dengan env memakai perbandingan waktu-konstan.
 *
 * @param {string} input
 * @returns {{ok: true} | {ok: false, reason: "closed" | "mismatch"}}
 */
function verifyRegistrationCode(input) {
  const expected = getRegistrationCode();
  if (!expected) return { ok: false, reason: "closed" };

  const given = Buffer.from(String(input ?? ""), "utf8");
  const secret = Buffer.from(expected, "utf8");

  // Panjang berbeda tidak bisa dibandingkan timingSafeEqual; tetap kembalikan mismatch.
  if (given.length !== secret.length) return { ok: false, reason: "mismatch" };
  if (!crypto.timingSafeEqual(given, secret)) return { ok: false, reason: "mismatch" };

  return { ok: true };
}

module.exports = { getRegistrationCode, isRegistrationOpen, verifyRegistrationCode };
