import assert from "node:assert/strict";
import test from "node:test";
import {
  parseStrictJson,
  StrictJsonParseError,
  type StrictJsonErrorCode,
} from "../src/strict-json.js";

function expectCode(
  input: string,
  code: StrictJsonErrorCode,
  options?: Parameters<typeof parseStrictJson>[1],
): void {
  assert.throws(
    () => parseStrictJson(input, options),
    (error: unknown) => {
      assert.ok(error instanceof StrictJsonParseError);
      assert.equal(error.code, code);
      return true;
    },
  );
}

test("parses deterministic nested JSON and scalar roots", () => {
  const value = parseStrictJson(
    ' {"z":1,"a":[true,false,null,-12.5,6.02e2],"nested":{"s":"ok\\nnext"}} ',
  );
  assert.deepEqual(value, {
    z: 1,
    a: [true, false, null, -12.5, 602],
    nested: { s: "ok\nnext" },
  });
  assert.equal(parseStrictJson("true"), true);
  assert.equal(parseStrictJson("-0"), -0);
  assert.equal(parseStrictJson('""'), "");
});

test("accepts raw and escaped surrogate pairs but rejects lone surrogates", () => {
  assert.deepEqual(
    parseStrictJson('{"raw":"😀","escaped":"\\ud83d\\ude00"}'),
    { raw: "😀", escaped: "😀" },
  );
  expectCode('{"x":"\ud800"}', "invalid_unicode_scalar");
  expectCode('{"x":"\udc00"}', "invalid_unicode_scalar");
  expectCode('{"x":"\\ud800"}', "invalid_unicode_scalar");
  expectCode('{"x":"\\ud83d\\u0041"}', "invalid_unicode_scalar");
  expectCode('{"x":"\\udc00"}', "invalid_unicode_scalar");
});

test("rejects duplicate keys including escaped-equivalent names", () => {
  expectCode('{"a":1,"a":2}', "duplicate_key");
  expectCode('{"a":{"x":1},"a":{"x":2}}', "duplicate_key");
  expectCode('{"a":1,"\\u0061":2}', "duplicate_key");
  expectCode('{"a":1,"b":{"c":1,"c":2}}', "duplicate_key");
});

test("rejects BOM, malformed syntax, trailing data and invalid numbers", () => {
  expectCode("\uFEFF{}", "unexpected_bom");
  expectCode("", "unexpected_end");
  expectCode(" ", "unexpected_end");
  expectCode("{", "unexpected_end");
  expectCode('{"a":1,}', "unexpected_token");
  expectCode("[1,]", "unexpected_token");
  expectCode('{"a" 1}', "unexpected_token");
  expectCode('{"a":1} trailing', "unexpected_token");
  expectCode("01", "invalid_number");
  expectCode("1.", "invalid_number");
  expectCode("1e", "invalid_number");
  expectCode("1e400", "number_out_of_range");
  expectCode("NaN", "unexpected_token");
});

test("rejects raw controls, bad escapes and unescaped line separators in strings", () => {
  expectCode('{"x":"a\nb"}', "invalid_control_character");
  expectCode('{"x":"\\q"}', "invalid_escape");
  expectCode('{"x":"\\u12x4"}', "invalid_escape");
  expectCode("'single'", "unexpected_token");
});

test("enforces depth, character and string limits", () => {
  expectCode("[[[0]]]", "nesting_too_deep", { maxDepth: 2 });
  expectCode('{"long":"12345"}', "string_too_long", { maxStringLength: 4 });
  expectCode('{"x":1}', "input_too_large", { maxChars: 4 });
  assert.deepEqual(parseStrictJson("[[[0]]]", { maxDepth: 3 }), [[[0]]]);
});

test("keeps __proto__ as an own data property without prototype pollution", () => {
  const value = parseStrictJson('{"__proto__":{"polluted":true},"constructor":1}');
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(value, "__proto__"), true);
  assert.equal((value as Record<string, unknown>).__proto__ instanceof Object, true);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test("rejects non-string values at the parser boundary", () => {
  assert.throws(
    () => parseStrictJson(123 as unknown as string),
    (error: unknown) => {
      assert.ok(error instanceof StrictJsonParseError);
      assert.equal(error.code, "input_not_string");
      return true;
    },
  );
});
