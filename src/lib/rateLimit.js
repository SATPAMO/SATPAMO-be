/**
 * rateLimit.js
 * Limiter in-memory sederhana (tanpa dependensi) untuk endpoint publik
 * yang rawan brute-force seperti aktivasi akun berbasis NIM.
 */

const buckets = new Map();

/** Buang entri yang jendelanya sudah lewat agar Map tidak tumbuh terus. */
function sweep(now) {
  for (const [key, bucket] of buckets.entries()) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

/**
 * Catat satu percobaan untuk `key`.
 *
 * @param {string} key - kunci unik (misal: `activation:202401001`)
 * @param {number} limit - jumlah maksimum percobaan per jendela
 * @param {number} windowMs - panjang jendela dalam milidetik
 * @returns {{allowed: boolean, remaining: number, retryAfterMs: number}}
 */
function hit(key, limit, windowMs) {
  const now = Date.now();
  if (buckets.size > 5000) sweep(now);

  let bucket = buckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }

  bucket.count += 1;

  const allowed = bucket.count <= limit;
  return {
    allowed,
    remaining: Math.max(0, limit - bucket.count),
    retryAfterMs: allowed ? 0 : bucket.resetAt - now,
  };
}

/** Lihat sisa kuota tanpa menambah hitungan. */
function peek(key) {
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= Date.now()) return null;
  return { count: bucket.count, resetAt: bucket.resetAt };
}

/** Reset seluruh bucket — dipakai oleh test agar tidak saling bocor. */
function reset() {
  buckets.clear();
}

module.exports = { hit, peek, reset };
