const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

// Mengisi penanda hasPhoto untuk record lama yang fotonya sudah tersimpan
// sebelum kolom penanda ini ada.
async function main() {
  const updated = await prisma.$executeRawUnsafe(
    "UPDATE attendances SET hasPhoto = (photo IS NOT NULL AND photo <> '') WHERE hasPhoto = 0"
  );
  const total = await prisma.attendance.count({ where: { hasPhoto: true } });
  console.log(`backfill selesai: ${updated} baris diperbarui, total berfoto: ${total}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
