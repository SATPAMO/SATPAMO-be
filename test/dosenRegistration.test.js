process.env.JWT_SECRET = process.env.JWT_SECRET || "test_jwt_secret_key";
process.env.DOSEN_REGISTRATION_CODE = "KODE-RAHASIA-TEST";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const express = require("express");
const jwt = require("jsonwebtoken");
const prisma = require("../src/lib/prisma");
const authRouter = require("../src/routes/auth.routes");
const rateLimit = require("../src/lib/rateLimit");
const {
  getRegistrationCode,
  isRegistrationOpen,
  verifyRegistrationCode,
} = require("../src/lib/dosenRegistration");

const ENV_KEY = "DOSEN_REGISTRATION_CODE";

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  return app;
}

describe("Registration gate helper", () => {
  const original = process.env[ENV_KEY];

  beforeEach(() => {
    process.env[ENV_KEY] = "KODE-RAHASIA-TEST";
  });

  after(() => {
    process.env[ENV_KEY] = original;
  });

  it("accepts an exact code", () => {
    assert.deepStrictEqual(verifyRegistrationCode("KODE-RAHASIA-TEST"), { ok: true });
  });

  it("trims surrounding whitespace before comparing", () => {
    process.env[ENV_KEY] = "  KODE-RAHASIA-TEST  ";
    assert.strictEqual(getRegistrationCode(), "KODE-RAHASIA-TEST");
    assert.deepStrictEqual(verifyRegistrationCode("KODE-RAHASIA-TEST"), { ok: true });
  });

  it("rejects a wrong code", () => {
    assert.deepStrictEqual(verifyRegistrationCode("kode-salah"), {
      ok: false,
      reason: "mismatch",
    });
  });

  it("rejects a code with the right prefix but different length", () => {
    assert.deepStrictEqual(verifyRegistrationCode("KODE-RAHASIA-TEST-2"), {
      ok: false,
      reason: "mismatch",
    });
  });

  it("rejects empty, undefined, and null input", () => {
    assert.strictEqual(verifyRegistrationCode("").ok, false);
    assert.strictEqual(verifyRegistrationCode(undefined).ok, false);
    assert.strictEqual(verifyRegistrationCode(null).ok, false);
  });

  it("closes registration when the env is empty", () => {
    process.env[ENV_KEY] = "";
    assert.strictEqual(isRegistrationOpen(), false);
    assert.deepStrictEqual(verifyRegistrationCode(""), { ok: false, reason: "closed" });
    assert.deepStrictEqual(verifyRegistrationCode("apa-saja"), { ok: false, reason: "closed" });
  });

  it("closes registration when the env is missing", () => {
    delete process.env[ENV_KEY];
    assert.strictEqual(isRegistrationOpen(), false);
    assert.deepStrictEqual(verifyRegistrationCode("apa-saja"), { ok: false, reason: "closed" });
  });
});

describe("POST /api/auth/register", () => {
  let server;
  let baseUrl;

  const originals = {
    dosenFindFirst: prisma.dosen.findFirst,
    dosenCreate: prisma.dosen.create,
  };

  const validBody = {
    username: "dosenbaru",
    email: "dosenbaru@sama.ac.id",
    password: "rahasia123",
  };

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
    prisma.dosen.findFirst = originals.dosenFindFirst;
    prisma.dosen.create = originals.dosenCreate;
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    rateLimit.reset();
    process.env[ENV_KEY] = "KODE-RAHASIA-TEST";
    process.env.JWT_SECRET = "test_jwt_secret_key";
    prisma.dosen.findFirst = async () => null;
    prisma.dosen.create = async ({ data }) => ({
      id: "dsn-new",
      username: data.username,
      email: data.email,
      role: data.role,
      createdAt: new Date().toISOString(),
    });
  });

  function post(body) {
    return fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("rejects a request without a registration code", async () => {
    const res = await post(validBody);
    const body = await res.json();
    assert.strictEqual(res.status, 400);
    assert.strictEqual(body.success, false);
    assert.match(JSON.stringify(body.errors), /Kode akses dosen wajib diisi/);
  });

  it("rejects a wrong registration code with 403", async () => {
    const res = await post({ ...validBody, registrationCode: "salah" });
    const body = await res.json();
    assert.strictEqual(res.status, 403);
    assert.strictEqual(body.code, "INVALID_REGISTRATION_CODE");
  });

  it("closes registration when no code is configured on the server", async () => {
    process.env[ENV_KEY] = "";
    const res = await post({ ...validBody, registrationCode: "apa-saja" });
    const body = await res.json();
    assert.strictEqual(res.status, 403);
    assert.strictEqual(body.code, "REGISTRATION_CLOSED");
  });

  it("creates a DOSEN account with the correct code", async () => {
    const res = await post({ ...validBody, registrationCode: "KODE-RAHASIA-TEST" });
    const body = await res.json();
    assert.strictEqual(res.status, 201);
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.data.dosen.role, "DOSEN");
    assert.strictEqual(jwt.decode(body.data.token).role, "DOSEN");
  });

  it("ignores a role field in the body so nobody can self-promote to ADMIN", async () => {
    let createdRole;
    prisma.dosen.create = async ({ data }) => {
      createdRole = data.role;
      return {
        id: "dsn-new",
        username: data.username,
        email: data.email,
        role: data.role,
        createdAt: new Date().toISOString(),
      };
    };

    const res = await post({
      ...validBody,
      registrationCode: "KODE-RAHASIA-TEST",
      role: "ADMIN",
    });
    const body = await res.json();
    assert.strictEqual(res.status, 201);
    assert.strictEqual(createdRole, "DOSEN");
    assert.strictEqual(body.data.dosen.role, "DOSEN");
  });

  it("does not leak whether an email is registered when the code is wrong", async () => {
    let findFirstCalled = false;
    prisma.dosen.findFirst = async () => {
      findFirstCalled = true;
      return { id: "existing", email: validBody.email, username: "lain" };
    };

    const res = await post({
      ...validBody,
      registrationCode: "salah",
    });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(findFirstCalled, false);
  });

  it("rate limits repeated wrong codes from the same IP", async () => {
    const statuses = [];
    for (let i = 0; i < 7; i += 1) {
      const res = await post({ ...validBody, registrationCode: "salah" });
      statuses.push(res.status);
    }
    assert.strictEqual(statuses[0], 403);
    assert.strictEqual(statuses[statuses.length - 1], 429);
  });
});
