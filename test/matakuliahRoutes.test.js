process.env.JWT_SECRET = "test_jwt_secret_key";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const express = require("express");
const jwt = require("jsonwebtoken");
const prisma = require("../src/lib/prisma");
const matakuliahRouter = require("../src/routes/matakuliah.routes");

const originalMethods = {
  findMany: prisma.mataKuliah.findMany,
  findUnique: prisma.mataKuliah.findUnique,
  create: prisma.mataKuliah.create,
  update: prisma.mataKuliah.update,
  delete: prisma.mataKuliah.delete,
};

function token(role = "DOSEN") {
  return jwt.sign({ id: "dosen-1", username: "dosen", role }, process.env.JWT_SECRET);
}

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/matakuliah", matakuliahRouter);
  return app;
}

let server;
let baseUrl;

before(async () => {
  const app = buildTestApp();
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  prisma.mataKuliah.findMany = originalMethods.findMany;
  prisma.mataKuliah.findUnique = originalMethods.findUnique;
  prisma.mataKuliah.create = originalMethods.create;
  prisma.mataKuliah.update = originalMethods.update;
  prisma.mataKuliah.delete = originalMethods.delete;
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  prisma.mataKuliah.findMany = originalMethods.findMany;
  prisma.mataKuliah.findUnique = originalMethods.findUnique;
  prisma.mataKuliah.create = originalMethods.create;
  prisma.mataKuliah.update = originalMethods.update;
  prisma.mataKuliah.delete = originalMethods.delete;
});

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}/api/matakuliah${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token()}`,
      ...(options.headers || {}),
    },
  });
  return { status: response.status, body: await response.json() };
}

describe("Mata kuliah catalog", () => {
  it("lists courses with their class counts", async () => {
    prisma.mataKuliah.findMany = async () => [
      {
        id: "mk-1",
        kode: "TIF-301",
        nama: "Pemrograman Web Lanjut",
        sks: 3,
        jurusan: "Teknik Informatika",
        semester: 5,
        _count: { kelas: 2 },
      },
    ];

    const { status, body } = await request("");

    assert.strictEqual(status, 200);
    assert.strictEqual(body.total, 1);
    assert.strictEqual(body.data[0].totalKelas, 2);
  });

  it("rejects a duplicate course code", async () => {
    prisma.mataKuliah.findUnique = async () => ({ id: "mk-1", kode: "TIF-301" });

    const { status, body } = await request("", {
      method: "POST",
      body: JSON.stringify({ kode: "tif-301", nama: "Duplikat", sks: 3 }),
    });

    assert.strictEqual(status, 400);
    assert.match(body.message, /sudah digunakan/i);
  });

  it("creates a course and normalizes the code", async () => {
    prisma.mataKuliah.findUnique = async () => null;
    prisma.mataKuliah.create = async ({ data }) => ({ id: "mk-2", ...data });

    const { status, body } = await request("", {
      method: "POST",
      body: JSON.stringify({ kode: "tif-999", nama: "Cloud Computing", sks: 3 }),
    });

    assert.strictEqual(status, 201);
    assert.strictEqual(body.data.kode, "TIF-999");
    assert.strictEqual(body.data.sks, 3);
    assert.strictEqual(body.data.totalKelas, 0);
  });

  it("refuses to delete a course that is still used by a class", async () => {
    prisma.mataKuliah.findUnique = async () => ({
      id: "mk-1",
      nama: "Pemrograman Web Lanjut",
      _count: { kelas: 1 },
    });

    const { status, body } = await request("/mk-1", { method: "DELETE" });

    assert.strictEqual(status, 400);
    assert.match(body.message, /masih dipakai/i);
  });

  it("blocks mahasiswa from managing the catalog", async () => {
    const response = await fetch(`${baseUrl}/api/matakuliah`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token("MAHASISWA")}`,
      },
      body: JSON.stringify({ kode: "TIF-999", nama: "Cloud Computing", sks: 3 }),
    });

    assert.strictEqual(response.status, 403);
  });
});
