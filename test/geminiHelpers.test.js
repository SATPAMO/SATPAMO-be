const { describe, it } = require("node:test");
const assert = require("node:assert");
const {
  parseJsonResponse,
  normalizeConfidence,
  normalizeSelfieResult,
} = require("../src/services/gemini.service");

describe("Gemini service helpers", () => {
  it("parses JSON wrapped in markdown fence", () => {
    const parsed = parseJsonResponse('```json\n{"verdict":"VERIFIED"}\n```');
    assert.deepStrictEqual(parsed, { verdict: "VERIFIED" });
  });

  it("returns null for non-JSON output", () => {
    assert.strictEqual(parseJsonResponse("maaf, saya tidak bisa"), null);
  });

  it("normalizes confidence from 0-1 and 0-100 scales", () => {
    assert.strictEqual(normalizeConfidence(0.92), 92);
    assert.strictEqual(normalizeConfidence(86), 86);
    assert.strictEqual(normalizeConfidence(150), 100);
    assert.strictEqual(normalizeConfidence(undefined), 0);
  });

  it("forces REJECTED verdict when no real person detected", () => {
    const result = normalizeSelfieResult({
      verdict: "VERIFIED",
      isRealPerson: false,
      isFaceClear: false,
      spoofDetected: true,
      confidence: 0.7,
      environment: "layar",
      reason: "foto layar",
    });

    assert.strictEqual(result.verdict, "REJECTED");
    assert.strictEqual(result.confidence, 70);
  });

  it("derives verdict when model omits it", () => {
    assert.strictEqual(
      normalizeSelfieResult({ isRealPerson: true, isFaceClear: false, spoofDetected: false }).verdict,
      "SUSPICIOUS"
    );
    assert.strictEqual(
      normalizeSelfieResult({ isRealPerson: true, isFaceClear: true, spoofDetected: false }).verdict,
      "VERIFIED"
    );
  });
});
