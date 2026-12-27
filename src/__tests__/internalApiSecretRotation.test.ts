/**
 * Internal secret rotation: while INTERNAL_API_SECRET is rotated, the value
 * being retired is still accepted, so the services that send it (every product
 * emitting events, the operator, the worker) can move to the new value at
 * different times without a refused request in between
 */

import { describe, expect, test } from "bun:test";

import isInternalApiSecret from "lib/auth/isInternalApiSecret";
import isServiceKeyRequest from "lib/auth/isServiceKeyRequest";

const CURRENT = "c".repeat(64);
const PREVIOUS = "p".repeat(64);

describe("isInternalApiSecret", () => {
  test("accepts the current secret", () => {
    expect(isInternalApiSecret(CURRENT, [CURRENT, undefined])).toBe(true);
  });

  test("accepts the previous secret during a rotation", () => {
    expect(isInternalApiSecret(PREVIOUS, [CURRENT, PREVIOUS])).toBe(true);
    expect(isInternalApiSecret(CURRENT, [CURRENT, PREVIOUS])).toBe(true);
  });

  test("refuses the previous secret once it is unset", () => {
    expect(isInternalApiSecret(PREVIOUS, [CURRENT, undefined])).toBe(false);
    expect(isInternalApiSecret(PREVIOUS, [CURRENT, ""])).toBe(false);
  });

  test("refuses other keys, and everything when nothing is configured", () => {
    expect(isInternalApiSecret("x".repeat(64), [CURRENT, PREVIOUS])).toBe(
      false,
    );
    expect(isInternalApiSecret("", [CURRENT, PREVIOUS])).toBe(false);
    expect(isInternalApiSecret("", [undefined, undefined])).toBe(false);
    expect(isInternalApiSecret("", ["", ""])).toBe(false);
  });
});

describe("isServiceKeyRequest during a rotation", () => {
  test("exempts either value from the IP rate limit", () => {
    for (const key of [CURRENT, PREVIOUS]) {
      expect(isServiceKeyRequest(`Bearer ${key}`, [CURRENT, PREVIOUS])).toBe(
        true,
      );
    }
    expect(isServiceKeyRequest(`Bearer ${PREVIOUS}`, [CURRENT])).toBe(false);
  });
});
