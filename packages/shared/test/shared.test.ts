import { describe, expect, test } from "bun:test";
import {
  DelegateTaskInputSchema,
  redactSensitiveText,
  sanitizeSlug,
} from "../src/index.ts";

describe("sanitizeSlug", () => {
  test("normalizes valid slugs", () => {
    expect(sanitizeSlug("Fix_Pay Retry!!")).toBe("fix-pay-retry");
    expect(sanitizeSlug("a".repeat(60)).length).toBe(40);
  });

  test("rejects traversal and separators", () => {
    expect(() => sanitizeSlug("../evil")).toThrow();
    expect(() => sanitizeSlug("foo/bar")).toThrow();
    expect(() => sanitizeSlug("foo\\bar")).toThrow();
    expect(() => sanitizeSlug("!!!")).toThrow();
  });
});

describe("redactSensitiveText", () => {
  test("preserves 40-char git SHA, 64-char SHA256, and UUID", () => {
    const sha1 = "517e58648a92c22e3f10fa9152f80cbc2f205c7b";
    const sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const input = `commit=${sha1} hash=${sha256} id=${uuid}`;
    expect(redactSensitiveText(input)).toBe(input);
  });

  test("redacts high-confidence keys, bearer tokens, private keys, and .env secrets", () => {
    const sample = [
      "sk-proj-1234567890abcdef12345678",
      "ghp_abcdefghijklmnopqrstuvwxyz1234",
      "AKIAIOSFODNN7EXAMPLE",
      "Authorization: Bearer super_secret_token_value",
      "OPENAI_API_KEY=\"my-raw-key\"",
      "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const redacted = redactSensitiveText(sample);
    expect(redacted).not.toContain("1234567890abcdef");
    expect(redacted).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("super_secret_token_value");
    expect(redacted).not.toContain("my-raw-key");
    expect(redacted).not.toContain("BEGIN RSA PRIVATE KEY");
  });
});

describe("MCP tool schemas", () => {
  test("sanitizes delegate_task slug via transform", () => {
    const parsed = DelegateTaskInputSchema.parse({
      slug: "Add Login Form",
      brief: "Implement login page",
    });
    expect(parsed.slug).toBe("add-login-form");
  });
});
