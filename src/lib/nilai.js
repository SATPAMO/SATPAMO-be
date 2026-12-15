// Skala nilai huruf yang dipakai bersama oleh input dosen dan transkrip mahasiswa.
// Bobot mengikuti konvensi 4.00 dan dipakai untuk menghitung IPS/IPK berbobot SKS.
const GRADES = [
  { huruf: "A", bobot: 4.0 },
  { huruf: "A-", bobot: 3.75 },
  { huruf: "B+", bobot: 3.5 },
  { huruf: "B", bobot: 3.0 },
  { huruf: "B-", bobot: 2.75 },
  { huruf: "C+", bobot: 2.5 },
  { huruf: "C", bobot: 2.0 },
  { huruf: "D", bobot: 1.0 },
  { huruf: "E", bobot: 0.0 },
];

const BOBOT_BY_HURUF = new Map(GRADES.map((g) => [g.huruf, g.bobot]));

/** Kosong (null/"") berarti nilai belum diisi, bukan nilai E. */
function resolveGrade(raw) {
  if (raw === null || raw === undefined) return null;
  const huruf = String(raw).trim().toUpperCase();
  if (huruf === "") return null;
  const bobot = BOBOT_BY_HURUF.get(huruf);
  if (bobot === undefined) return undefined;
  return { huruf, bobot };
}

function isGradeLetter(huruf) {
  return BOBOT_BY_HURUF.has(String(huruf || "").toUpperCase());
}

/** Rata-rata berbobot SKS; 0 bila belum ada nilai. */
function weightedAverage(rows) {
  const totalSks = rows.reduce((sum, r) => sum + r.sks, 0);
  if (totalSks === 0) return 0;
  const totalBobot = rows.reduce((sum, r) => sum + r.bobot * r.sks, 0);
  return Math.round((totalBobot / totalSks) * 100) / 100;
}

module.exports = { GRADES, resolveGrade, isGradeLetter, weightedAverage };
