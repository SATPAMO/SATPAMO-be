process.env.JWT_SECRET = "test_jwt_secret_key";
process.env.CLIENT_APP_URL = "http://localhost:5173";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const express = require("express");
const http = require("node:http");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const prisma = require("../src/lib/prisma");
const authRouter = require("../src/routes/auth.routes");
const rateLimit = require("../src/lib/rateLimit");

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  return app;
}

const originalMethods = {
  findUnique: prisma.mahasiswa.findUnique,
  updateMany: prisma.mahasiswa.updateMany,
  update: prisma.mahasiswa.update,
  mahasiswaFindFirst: prisma.mahasiswa.findFirst,
  dosenFindFirst: prisma.dosen.findFirst,
};
const smtpEnvKeys = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "EMAIL_USER", "EMAIL_PASS"];
const originalSmtpEnv = Object.fromEntries(smtpEnvKeys.map((key) => [key, process.env[key]]));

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
  prisma.mahasiswa.findUnique = originalMethods.findUnique;
  prisma.mahasiswa.updateMany = originalMethods.updateMany;
  prisma.mahasiswa.update = originalMethods.update;
  prisma.mahasiswa.findFirst = originalMethods.mahasiswaFindFirst;
  prisma.dosen.findFirst = originalMethods.dosenFindFirst;
  for (const key of smtpEnvKeys) {
    if (originalSmtpEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalSmtpEnv[key];
  }
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  rateLimit.reset();
  for (const key of smtpEnvKeys) delete process.env[key];
});

async function post(path, body) {
  return fetch(`${baseUrl}/api/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// fetch() tidak mengizinkan override header Host, jadi pakai http.request
// untuk menguji origin tautan saat aplikasi mengakses lewat IP LAN.
function postWithHost(path, body, host) {
  const url = new URL(`${baseUrl}/api/auth/${path}`);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: { "Content-Type": "application/json", Host: host },
      },
      (response) => {
        let raw = "";
        response.on("data", (chunk) => (raw += chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode, body: JSON.parse(raw) })
        );
      }
    );
    request.on("error", reject);
    request.end(JSON.stringify(body));
  });
}

describe("Mahasiswa email verification delivery", () => {
  it("reports simulation and returns the verification link when SMTP is not configured", async () => {
    const student = {
      id: "mhs-verify-1",
      nim: "202401001",
      name: "Budi Santoso",
      email: "budi@gmail.com",
      password: "",
      jurusan: "Informatika",
      semester: 1,
      createdAt: new Date().toISOString(),
    };

    prisma.mahasiswa.findUnique = async () => student;
    prisma.mahasiswa.updateMany = async () => ({ count: 1 });
    prisma.mahasiswa.findFirst = async () => null;
    prisma.dosen.findFirst = async () => null;

    const response = await post("register-mahasiswa", {
      nim: student.nim,
      name: student.name,
      email: student.email,
      password: "rahasia123",
    });
    const body = await response.json();

    assert.strictEqual(response.status, 200);
    assert.strictEqual(body.data.emailVerification, "dev-mode");
    // Aktivasi tidak lagi mengeluarkan token login: login menunggu verifikasi email.
    assert.strictEqual(body.data.token, undefined);
    assert.match(body.data.devVerificationUrl, /\/api\/auth\/verify-email\?token=/);
    assert.match(body.message, /SMTP belum dikonfigurasi/i);
  });

  it("sends verification after activating through the activation-token endpoint", async () => {
    const student = {
      id: "mhs-verify-2",
      nim: "202401002",
      name: "Dewi Rahayu",
      email: "dewi@gmail.com",
      password: "",
      jurusan: "Informatika",
      semester: 1,
      createdAt: new Date().toISOString(),
    };
    const activationToken = jwt.sign(
      { mahasiswaId: student.id, nim: student.nim, email: student.email, type: "ACCOUNT_ACTIVATION" },
      process.env.JWT_SECRET,
      { expiresIn: "24h" }
    );

    prisma.mahasiswa.findUnique = async () => student;
    prisma.mahasiswa.update = async ({ data }) => ({ ...student, password: data.password });

    const response = await post("activate", { token: activationToken, password: "rahasia123" });
    const body = await response.json();

    assert.strictEqual(response.status, 200);
    assert.strictEqual(body.data.emailVerification, "dev-mode");
    assert.strictEqual(body.data.token, undefined);
    assert.match(body.data.devVerificationUrl, /\/api\/auth\/verify-email\?token=/);
  });

  it("uses the address the app connected through for the verification link", async () => {
    const student = {
      id: "mhs-verify-3",
      nim: "202401004",
      name: "Eko Prasetyo",
      email: "eko@gmail.com",
      password: "",
      jurusan: "Informatika",
      semester: 1,
      createdAt: new Date().toISOString(),
    };

    prisma.mahasiswa.findUnique = async () => student;
    prisma.mahasiswa.updateMany = async () => ({ count: 1 });
    prisma.mahasiswa.findFirst = async () => null;
    prisma.dosen.findFirst = async () => null;

    const response = await postWithHost(
      "register-mahasiswa",
      {
        nim: student.nim,
        name: student.name,
        email: student.email,
        password: "rahasia123",
      },
      "192.168.50.9:3001"
    );
    const body = response.body;

    assert.strictEqual(response.status, 200);
    assert.match(
      body.data.devVerificationUrl,
      /^http:\/\/192\.168\.50\.9:3001\/api\/auth\/verify-email\?token=/
    );
  });
});

describe("Login requires a verified email", () => {
  const hashedPassword = bcrypt.hashSync("rahasia123", 4);

  function stubMahasiswa(emailVerifiedAt) {
    prisma.mahasiswa.findFirst = async () => ({
      id: "mhs-login-1",
      nim: "202401003",
      name: "Citra Lestari",
      email: "citra@gmail.com",
      password: hashedPassword,
      emailVerifiedAt,
      jurusan: "Informatika",
      semester: 3,
      createdAt: new Date().toISOString(),
    });
    prisma.dosen.findFirst = async () => null;
  }

  it("blocks login while emailVerifiedAt is still null", async () => {
    stubMahasiswa(null);

    const response = await post("login", { identifier: "citra@gmail.com", password: "rahasia123" });
    const body = await response.json();

    assert.strictEqual(response.status, 403);
    assert.strictEqual(body.code, "EMAIL_NOT_VERIFIED");
    assert.strictEqual(body.data, undefined);
  });

  it("allows login once the email is verified", async () => {
    stubMahasiswa(new Date());

    const response = await post("login", { identifier: "citra@gmail.com", password: "rahasia123" });
    const body = await response.json();

    assert.strictEqual(response.status, 200);
    assert.ok(body.data.token);
    assert.strictEqual(body.data.mahasiswa.email, "citra@gmail.com");
  });
});
