/**
 * geofence.js
 * Utility untuk validasi geofencing lokasi presensi dinamis.
 * Lokasi dan radius dikontrol langsung dari web dashboard dosen secara real-time.
 */

// Radius bumi dalam meter
const EARTH_RADIUS_METERS = 6371000;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

/**
 * Menghitung jarak garis lurus (great-circle distance) antara dua titik koordinat.
 * @param {number} lat1 
 * @param {number} lon1 
 * @param {number} lat2 
 * @param {number} lon2 
 * @returns {number} jarak dalam satuan meter
 */
function calculateDistance(lat1, lon1, lat2, lon2) {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(EARTH_RADIUS_METERS * c * 10) / 10; // Bulatkan ke 1 desimal
}

// In-memory store untuk sesi geofence aktif yang dikontrol dari web dosen
const activeGeofences = new Map();

// Default: Geofence harus diaktifkan dari web dosen (default radius 100m)
const defaultSession = {
  isActive: true, // Radar geofence: default aktif, dapat dimatikan dosen (Bebas Lokasi)
  sessionOpen: false,
  latitude: parseFloat(process.env.CAMPUS_LATITUDE || "-6.89042"),
  longitude: parseFloat(process.env.CAMPUS_LONGITUDE || "107.61031"),
  radius: 100, // Default 100 meter
  ruangan: "Ruang 207",
  kelasId: "global",
  pin: null,
  qrNonce: null,
  qrTimestamp: null,
  kelasNama: null,
  closedAutomatically: false,
  closedAt: null,
  closedBy: null,
  updatedAt: new Date().toISOString(),
};
activeGeofences.set("global", { ...defaultSession });

// Hook penyimpanan. Diisi oleh sessionStore agar modul ini tetap bebas dari
// dependensi Prisma (dan tetap sinkron untuk seluruh pemanggil lama).
let persistHandler = null;

function registerSessionPersister(handler) {
  persistHandler = typeof handler === "function" ? handler : null;
}

/**
 * Mengambil status geofence aktif untuk kelas atau global.
 *
 * Sesi per kelas disimpan terpisah: kelas yang belum pernah menyetel sesi
 * mewarisi nilai default global, tetapi tidak ikut tertutup ketika kelas lain
 * ditutup. Tanpa pemisahan ini, auto-end satu kelas akan mematikan semua kelas.
 */
function getActiveGeofence(kelasId) {
  if (!kelasId || kelasId === "global") {
    return activeGeofences.get("global") || { ...defaultSession };
  }

  if (!activeGeofences.has(kelasId)) {
    const globalSession = activeGeofences.get("global") || defaultSession;
    activeGeofences.set(kelasId, {
      ...globalSession,
      sessionOpen: false,
      pin: null,
      qrNonce: null,
      qrTimestamp: null,
      kelasId,
    });
  }

  return activeGeofences.get(kelasId);
}

/**
 * Mengatur status aktif/nonaktif, radius geofence, dan token QR/PIN dari web dosen.
 */
function setActiveGeofence({
  kelasId = "global",
  isActive,
  sessionOpen,
  latitude,
  longitude,
  radius,
  ruangan,
  pin,
  qrNonce,
  qrTimestamp,
  kelasNama,
  pertemuanKe,
  closedAutomatically,
  closedAt,
  closedBy,
  // Sesi kelas disimpan terpisah; hanya sesi global (tanpa kelas) yang
  // menimpa fallback global.
  syncGlobal = !kelasId || kelasId === "global",
}) {
  const existing = getActiveGeofence(kelasId);
  const updated = {
    ...existing,
    ...(isActive !== undefined && { isActive: Boolean(isActive) }),
    ...(sessionOpen !== undefined && { sessionOpen: Boolean(sessionOpen) }),
    ...(latitude !== undefined && !isNaN(parseFloat(latitude)) && { latitude: parseFloat(latitude) }),
    ...(longitude !== undefined && !isNaN(parseFloat(longitude)) && { longitude: parseFloat(longitude) }),
    ...(radius !== undefined && !isNaN(parseFloat(radius)) && { radius: parseFloat(radius) }),
    ...(ruangan !== undefined && { ruangan: String(ruangan) }),
    ...(pin !== undefined && pin !== null && String(pin).trim() !== "" && { pin: String(pin).trim() }),
    ...(qrNonce !== undefined && qrNonce !== null && { qrNonce: String(qrNonce).trim() }),
    ...(qrTimestamp !== undefined && !isNaN(Number(qrTimestamp)) && { qrTimestamp: Number(qrTimestamp) }),
    ...(kelasNama !== undefined && kelasNama !== null && { kelasNama: String(kelasNama) }),
    ...(pertemuanKe !== undefined && pertemuanKe !== null && !isNaN(parseInt(pertemuanKe, 10)) && {
      pertemuanKe: parseInt(pertemuanKe, 10),
    }),
    ...(closedAutomatically !== undefined && { closedAutomatically: Boolean(closedAutomatically) }),
    ...(closedAt !== undefined && { closedAt: closedAt === null ? null : String(closedAt) }),
    ...(closedBy !== undefined && { closedBy: closedBy === null ? null : String(closedBy) }),
    kelasId: kelasId || "global",
    updatedAt: new Date().toISOString(),
  };

  // Dosen membuka sesi lagi -> penanda penutupan otomatis direset.
  if (sessionOpen === true) {
    updated.closedAutomatically = false;
    updated.closedAt = null;
    updated.closedBy = null;
  }

  // Setiap penutupan dicap waktu agar penutupan kemarin tidak mengunci
  // kelas hari ini (dan bisa dibersihkan oleh sweep).
  if (updated.sessionOpen === false && !updated.closedAt) {
    updated.closedAt = new Date().toISOString();
  }

  const targetKey = kelasId || "global";
  activeGeofences.set(targetKey, updated);
  if (syncGlobal) activeGeofences.set("global", updated); // sync global fallback

  // Persist ke DB bila kelas nyata (bukan "global"); kegagalan tidak boleh
  // menggagalkan respons HTTP, jadi ditangani di pemanggil secara async.
  if (persistHandler && targetKey !== "global") {
    persistHandler(targetKey, updated);
  }

  return updated;
}

/**
 * Menyuntikkan sesi hasil muat dari DB ke cache in-memory.
 * Dipakai saat server start agar status sesi tidak kembali ke default.
 * Nilai null/undefined diabaikan supaya tidak mengosongkan default yang valid.
 */
function hydrateSession(kelasId, session) {
  if (!kelasId || kelasId === "global" || !session) return null;

  const existing = activeGeofences.get(kelasId) || { ...defaultSession, kelasId };
  const hydrated = { ...existing };

  for (const [key, value] of Object.entries(session)) {
    if (value === null || value === undefined) continue;
    hydrated[key] = value;
  }

  hydrated.kelasId = kelasId;
  activeGeofences.set(kelasId, hydrated);
  return hydrated;
}

/**
 * Memvalidasi apakah koordinat mahasiswa berada di dalam radius geofence yang aktif dari web dosen.
 * @param {number} lat - Latitude mahasiswa
 * @param {number} lon - Longitude mahasiswa
 * @param {string} [kelasId] - ID kelas terkait
 */
function validateLocation(lat, lon, kelasId = "global") {
  const session = getActiveGeofence(kelasId);

  // Sesi ditutup dosen atau sudah ditutup otomatis -> presensi ditolak.
  if (session.sessionOpen === false) {
    const distance = calculateDistance(lat, lon, session.latitude, session.longitude);
    return {
      isSessionActive: false,
      isGeofenceActive: Boolean(session.isActive),
      isValid: false,
      distance,
      centerLat: session.latitude,
      centerLon: session.longitude,
      maxRadius: session.radius,
      ruangan: session.ruangan,
      reason: "Sesi presensi sudah ditutup. Mahasiswa tidak dapat check-in lagi.",
    };
  }

  // Jika geofence dinonaktifkan oleh dosen -> Mode Bebas Lokasi (mahasiswa diizinkan absen dari mana saja)
  if (!session.isActive) {
    const distance = calculateDistance(lat, lon, session.latitude, session.longitude);
    return {
      isSessionActive: true,
      isGeofenceActive: false,
      isValid: true,
      distance,
      centerLat: session.latitude,
      centerLon: session.longitude,
      maxRadius: session.radius,
      ruangan: session.ruangan,
      reason: "Bebas Lokasi: Area geofence dinonaktifkan oleh dosen. Presensi dapat dilakukan dari mana saja.",
    };
  }

  const distance = calculateDistance(lat, lon, session.latitude, session.longitude);
  const isValid = distance <= session.radius;

  return {
    isSessionActive: true,
    isGeofenceActive: true,
    isValid,
    distance,
    centerLat: session.latitude,
    centerLon: session.longitude,
    maxRadius: session.radius,
    ruangan: session.ruangan,
    reason: isValid
      ? `Valid (dalam radius ${session.radius}m dari ${session.ruangan})`
      : `Di luar radius geofence (${distance}m dari ${session.ruangan}, batas toleransi dosen ${session.radius}m)`,
  };
}

module.exports = {
  calculateDistance,
  getActiveGeofence,
  setActiveGeofence,
  registerSessionPersister,
  hydrateSession,
  validateLocation,
};
