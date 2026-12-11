process.env.JWT_SECRET = process.env.JWT_SECRET || "test_jwt_secret_key";
process.env.MAIL_DOMAIN_BLOCKLIST = "satpamo.ac.id";
process.env.CLIENT_APP_URL = "http://localhost:5173";

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert");
const jwt = require("jsonwebtoken");

const {
  normalizeEmail,
  maskName,
  maskEmail,
  isActivated,
  createVerifyEmailToken,
  buildVerifyEmailUrl,
  TOKEN_TYPE_VERIFY_EMAIL,
} = require("../src/lib/activation");
const rateLimit = require("../src/lib/rateLimit");

describe("Activation email policy", () => {
  it("rejects empty email", () => {
    const result = normalizeEmail("");
    assert.strictEqual(result.ok, false);
    assert.match(result.reason, /wajib/i);
  });

  it("rejects the dummy campus domain", () => {
    const result = normalizeEmail("budi@satpamo.ac.id");
    assert.strictEqual(result.ok, false);
    assert.match(result.reason, /satpamo\.ac\.id/);
  });

  it("rejects malformed email without a single @", () => {
    assert.strictEqual(normalizeEmail("budi.santoso").ok, false);
    assert.strictEqual(normalizeEmail("budi@@gmail.com").ok, false);
  });

  it("accepts and lowercases a personal email", () => {
    const result = normalizeEmail("  Budi.Santoso@Gmail.com ");
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.email, "budi.santoso@gmail.com");
  });
});

describe("Masking helpers", () => {
  it("masks a full name per word", () => {
    assert.strictEqual(maskName("Budi Santoso"), "B*** S******");
  });

  it("masks email while keeping domain", () => {
    assert.strictEqual(maskEmail("budi@gmail.com"), "b***i@gmail.com");
  });
});

describe("Account activation state", () => {
  it("treats empty password as not activated", () => {
    assert.strictEqual(isActivated({ password: "" }), false);
    assert.strictEqual(isActivated({ password: "   " }), false);
    assert.strictEqual(isActivated({}), false);
  });

  it("treats hashed password as activated", () => {
    assert.strictEqual(isActivated({ password: "$2a$12$abcdef" }), true);
  });
});

describe("Email verification token", () => {
  it("carries the verification type and 24h expiry", () => {
    const token = createVerifyEmailToken({
      id: "mhs-1",
      nim: "202401001",
      email: "budi@gmail.com",
    });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    assert.strictEqual(decoded.type, TOKEN_TYPE_VERIFY_EMAIL);
    assert.strictEqual(decoded.mahasiswaId, "mhs-1");
    assert.strictEqual(decoded.email, "budi@gmail.com");

    const ttlSeconds = decoded.exp - decoded.iat;
    assert.strictEqual(ttlSeconds, 24 * 60 * 60);
  });

  it("builds a verification URL pointing at the client app", () => {
    assert.strictEqual(
      buildVerifyEmailUrl("abc.def"),
      "http://localhost:5173/verifikasi-email?token=abc.def"
    );
  });

  it("builds a verification URL on the API origin when one is provided", () => {
    assert.strictEqual(
      buildVerifyEmailUrl("abc.def", "http://192.168.100.12:3001"),
      "http://192.168.100.12:3001/api/auth/verify-email?token=abc.def"
    );
  });
});

describe("Rate limiter", () => {
  beforeEach(() => rateLimit.reset());

  it("allows up to the limit then blocks", () => {
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(rateLimit.hit("k", 3, 60000).allowed, true);
    }
    const blocked = rateLimit.hit("k", 3, 60000);
    assert.strictEqual(blocked.allowed, false);
    assert.ok(blocked.retryAfterMs > 0);
  });

  it("tracks keys independently", () => {
    rateLimit.hit("nim-1", 1, 60000);
    assert.strictEqual(rateLimit.hit("nim-1", 1, 60000).allowed, false);
    assert.strictEqual(rateLimit.hit("nim-2", 1, 60000).allowed, true);
  });
});
