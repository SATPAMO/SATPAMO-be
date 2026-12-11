/**
 * locationGuard.js
 * Validasi metadata lokasi yang dikirim perangkat mahasiswa.
 *
 * Metadata dari klien (isMocked, accuracy, deviceTimestamp) bisa dipalsukan,
 * jadi modul ini dipakai sebagai lapis tambahan: menolak pola yang tidak
 * mungkin secara fisik walau klien mengaku lokasinya valid.
 */

const MAX_ACCURACY_METERS = 100;
const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000;
// ~198 km/jam: masih longgar untuk perpindahan antar gedung, cukup ketat
// untuk menolak lompatan koordinat hasil fake GPS.
const MAX_PLAUSIBLE_SPEED_MPS = 55;
const MIN_TELEPORT_INTERVAL_MS = 60 * 1000;
const EARTH_RADIUS_METERS = 6371000;

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

/** Jarak great-circle dalam meter. */
function distanceMeters(lat1, lon1, lat2, lon2) {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(EARTH_RADIUS_METERS * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
}

/**
 * Evaluasi metadata lokasi satu check-in.
 *
 * @param {{
 *   isMocked?: boolean|string,
 *   accuracy?: number|string|null,
 *   deviceTimestamp?: string|null,
 *   latitude?: number|string|null,
 *   longitude?: number|string|null,
 * }} raw
 * @param {{
 *   previous?: { latitude: number, longitude: number, checkIn?: Date|string|null }|null,
 *   now?: Date,
 *   requireAccuracy?: boolean,
 * }} [context]
 * @returns {{
 *   ok: boolean,
 *   reason: string|null,
 *   flags: {
 *     isMocked: boolean,
 *     accuracy: number|null,
 *     clockSkewMs: number|null,
 *     impliedSpeedMps: number|null,
 *   },
 * }}
 */
function evaluateLocationMetadata(raw = {}, context = {}) {
  const now = context.now instanceof Date ? context.now : new Date();
  const previous = context.previous || null;
  const requireAccuracy = context.requireAccuracy === true;

  const isMocked =
    raw.isMocked === true || String(raw.isMocked || "").toLowerCase() === "true";
  const accuracy = toFiniteNumber(raw.accuracy);
  const deviceFlags =
    raw.deviceFlags && typeof raw.deviceFlags === "object" ? raw.deviceFlags : {};
  const flags = {
    isMocked,
    accuracy,
    clockSkewMs: null,
    impliedSpeedMps: null,
    deviceFlags: Object.keys(deviceFlags).length ? deviceFlags : null,
  };

  if (isMocked) {
    return {
      ok: false,
      reason:
        "Presensi ditolak: perangkat terdeteksi memakai lokasi tiruan (fake GPS). Matikan aplikasi lokasi tiruan lalu coba lagi.",
      flags,
    };
  }

  // Penanda dari lapisan platform (Android): lokasi tiruan aktif atau
  // aplikasi mock provider terpasang.
  if (deviceFlags.mockLocationEnabled === true || deviceFlags.mockLocationActive === true) {
    return {
      ok: false,
      reason:
        "Presensi ditolak: lokasi tiruan aktif di perangkat. Matikan 'Aplikasi lokasi tiruan' di opsi pengembang lalu coba lagi.",
      flags,
    };
  }

  if (requireAccuracy && accuracy === null) {
    return {
      ok: false,
      reason:
        "Presensi ditolak: perangkat tidak mengirim akurasi GPS. Aktifkan lokasi presisi tinggi lalu coba lagi.",
      flags,
    };
  }

  if (accuracy !== null) {
    if (accuracy <= 0) {
      return {
        ok: false,
        reason: "Presensi ditolak: akurasi GPS 0 meter tidak wajar (indikasi lokasi tiruan).",
        flags,
      };
    }
    if (accuracy > MAX_ACCURACY_METERS) {
      return {
        ok: false,
        reason: `Presensi ditolak: akurasi GPS terlalu rendah (${Math.round(
          accuracy
        )} m). Aktifkan GPS akurasi tinggi lalu coba lagi.`,
        flags,
      };
    }
  }

  if (raw.deviceTimestamp) {
    const deviceTime = new Date(raw.deviceTimestamp);
    if (!Number.isNaN(deviceTime.getTime())) {
      const skew = Math.abs(now.getTime() - deviceTime.getTime());
      flags.clockSkewMs = skew;
      if (skew > MAX_CLOCK_SKEW_MS) {
        return {
          ok: false,
          reason:
            "Presensi ditolak: jam perangkat tidak sinkron dengan server. Aktifkan waktu otomatis lalu coba lagi.",
          flags,
        };
      }
    }
  }

  const latitude = toFiniteNumber(raw.latitude);
  const longitude = toFiniteNumber(raw.longitude);
  const prevLat = previous ? toFiniteNumber(previous.latitude) : null;
  const prevLon = previous ? toFiniteNumber(previous.longitude) : null;

  if (previous && latitude !== null && longitude !== null && prevLat !== null && prevLon !== null) {
    const prevTime = previous.checkIn ? new Date(previous.checkIn) : null;
    const hasPrevTime = prevTime && !Number.isNaN(prevTime.getTime());
    const elapsedMs = hasPrevTime ? now.getTime() - prevTime.getTime() : null;

    if (elapsedMs !== null && elapsedMs >= MIN_TELEPORT_INTERVAL_MS) {
      const seconds = elapsedMs / 1000;
      const distance = distanceMeters(prevLat, prevLon, latitude, longitude);
      const speed = distance / seconds;
      flags.impliedSpeedMps = Math.round(speed * 10) / 10;

      if (speed > MAX_PLAUSIBLE_SPEED_MPS) {
        return {
          ok: false,
          reason:
            "Presensi ditolak: perpindahan lokasi tidak wajar dibanding presensi sebelumnya. Pastikan GPS asli aktif.",
          flags,
        };
      }
    }
  }

  return { ok: true, reason: null, flags };
}

module.exports = {
  MAX_ACCURACY_METERS,
  MAX_CLOCK_SKEW_MS,
  MAX_PLAUSIBLE_SPEED_MPS,
  MIN_TELEPORT_INTERVAL_MS,
  distanceMeters,
  evaluateLocationMetadata,
};
