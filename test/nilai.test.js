const { describe, it } = require("node:test");
const assert = require("node:assert");
const { GRADES, resolveGrade, isGradeLetter, weightedAverage } = require("../src/lib/nilai");

describe("nilai helpers", () => {
  it("mengenali semua nilai huruf pada skala", () => {
    for (const g of GRADES) {
      const resolved = resolveGrade(g.huruf);
      assert.deepStrictEqual(resolved, { huruf: g.huruf, bobot: g.bobot });
    }
  });

  it("menganggap huruf kecil dan spasi sebagai nilai yang sama", () => {
    assert.deepStrictEqual(resolveGrade("  b+ "), { huruf: "B+", bobot: 3.5 });
  });

  it("null dan string kosong berarti belum dinilai", () => {
    assert.strictEqual(resolveGrade(null), null);
    assert.strictEqual(resolveGrade(""), null);
  });

  it("menolak nilai di luar skala", () => {
    assert.strictEqual(resolveGrade("Z"), undefined);
    assert.strictEqual(resolveGrade("AB"), undefined);
    assert.strictEqual(isGradeLetter("F"), false);
    assert.strictEqual(isGradeLetter("A-"), true);
  });

  it("menghitung rata-rata berbobot SKS", () => {
    assert.strictEqual(
      weightedAverage([
        { sks: 3, bobot: 4 },
        { sks: 2, bobot: 3 },
      ]),
      3.6
    );
    assert.strictEqual(weightedAverage([]), 0);
  });
});
