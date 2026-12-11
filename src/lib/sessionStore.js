/**
 * sessionStore.js
 * Penyimpanan persisten status sesi presensi per kelas (tabel `sesi_presensi`).
 *
 * Cache in-memory di geofence.js tetap menjadi jalur baca utama supaya
 * pemanggil lama tidak perlu berubah; modul ini hanya:
 *  - menyuntikkan sesi tersimpan ke cache saat server start, dan
 *  - menulis perubahan cache ke DB (hanya field yang berubah).
 *
 * Token QR tidak ikut disimpan karena berotasi tiap beberapa detik.
 */

const prisma = require("./prisma");
const { hydrateSession, registerSessionPersister } = require("./geofence");

// Nilai terakhir yang sudah tersimpan per kelas, dipakai untuk menyaring
// perubahan. Tanpa ini, setiap rotasi QR akan memicu tulis DB.
const lastPersisted = new Map();

/** Baris DB -> bentuk sesi in-memory. Nilai kosong dilewati agar default tetap. */
function toSession(row) {
  if (!row) return null;

  const session = {
    isActive: row.isGeofenceActive,
    sessionOpen: row.isOpen,
    latitude: row.latitude,
    longitude: row.longitude,
    radius: row.radius,
    ruangan: row.ruangan,
    pin: row.pin,
    closedAutomatically: row.closedAutomatically,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    closedBy: row.closedBy,
  };

  for (const key of Object.keys(session)) {
    if (session[key] === null || session[key] === undefined) delete session[key];
  }

  return session;
}

/** Bentuk sesi in-memory -> kolom DB. */
function toDbValues(kelasId, session) {
  const closedAt = session.closedAt ? new Date(session.closedAt) : null;

  return {
    kelasId,
    isOpen: session.sessionOpen !== false,
    isGeofenceActive: session.isActive !== false,
    ...(Number.isFinite(Number(session.radius)) && { radius: Math.round(Number(session.radius)) }),
    ...(Number.isFinite(Number(session.latitude)) && { latitude: Number(session.latitude) }),
    ...(Number.isFinite(Number(session.longitude)) && { longitude: Number(session.longitude) }),
    ruangan: session.ruangan === undefined ? undefined : session.ruangan,
    pin: session.pin === undefined ? undefined : session.pin,
    closedAutomatically: Boolean(session.closedAutomatically),
    closedAt: closedAt && !Number.isNaN(closedAt.getTime()) ? closedAt : null,
    closedBy: session.closedBy === undefined ? undefined : session.closedBy,
  };
}

/** Bandingkan dua nilai kolom; `undefined` berarti kolom tidak diubah. */
function sameValue(a, b) {
  if (a instanceof Date || b instanceof Date) {
    const left = a ? new Date(a).getTime() : null;
    const right = b ? new Date(b).getTime() : null;
    return left === right;
  }
  if (a === undefined || b === undefined) return true;
  return a === b;
}

/**
 * Field yang benar-benar berubah sejak penulisan terakhir.
 * Null bila tidak ada perubahan berarti.
 */
function pickChanges(kelasId, session) {
  const next = toDbValues(kelasId, session);
  const last = lastPersisted.get(kelasId);

  if (!last) return next;

  const diff = { kelasId };
  for (const [key, value] of Object.entries(next)) {
    if (key === "kelasId") continue;
    if (!sameValue(last[key], value)) diff[key] = value;
  }

  return Object.keys(diff).length > 1 ? diff : null;
}

/**
 * Tulis satu sesi kelas ke DB. Dipanggil fire-and-forget dari setActiveGeofence,
 * jadi kegagalan hanya dicatat dan tidak memengaruhi respons HTTP.
 *
 * Penulisan per kelas diantrikan agar dua permintaan berdekatan tidak saling
 * menimpa (upsert pada unique key yang sama bisa balapan).
 */
const writeQueues = new Map();

function persistSession(kelasId, session) {
  if (!kelasId || kelasId === "global") return Promise.resolve();

  const prev = writeQueues.get(kelasId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => writeSession(kelasId, session))
    .finally(() => {
      if (writeQueues.get(kelasId) === next) writeQueues.delete(kelasId);
    });

  writeQueues.set(kelasId, next);
  return next;
}

async function writeSession(kelasId, session) {
  const changes = pickChanges(kelasId, session);
  if (!changes) return;

  try {
    const create = toDbValues(kelasId, session);
    await prisma.sesiPresensi.upsert({
      where: { kelasId },
      create,
      update: changes,
    });
    lastPersisted.set(kelasId, create);
  } catch (err) {
    // Kelas bisa saja sudah dihapus; jangan sampai menggagalkan request.
    console.error(`[SESI] Gagal menyimpan sesi kelas ${kelasId}:`, err.message);
  }
}

/**
 * Muat semua sesi tersimpan ke cache in-memory. Dipanggil sekali saat start.
 * Baris yang kelasnya sudah tidak ada otomatis terhapus lewat relasi cascade.
 */
async function loadSessions() {
  try {
    const rows = await prisma.sesiPresensi.findMany();
    for (const row of rows) {
      hydrateSession(row.kelasId, toSession(row));
      lastPersisted.set(row.kelasId, toDbValues(row.kelasId, toSession(row)));
    }
    return rows.length;
  } catch (err) {
    console.error("[SESI] Gagal memuat sesi tersimpan:", err.message);
    return 0;
  }
}

/** Lupakan cache tulis untuk satu kelas (dipakai saat kelas dihapus/test). */
function forgetSession(kelasId) {
  lastPersisted.delete(kelasId);
}

// Setiap perubahan sesi kelas otomatis ikut tersimpan.
registerSessionPersister(persistSession);

module.exports = {
  loadSessions,
  persistSession,
  forgetSession,
};
