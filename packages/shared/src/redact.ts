const EXACT_HEX_HASH = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const EXACT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const PREFIX_PATTERNS: RegExp[] = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
];

const BEARER_RE = /(Authorization\s*:\s*Bearer\s+|Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;

const ENV_SECRET_RE =
  /^(\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)\s*=\s*)(["']?)([^"'\r\n]+)(\2)/gm;

function isWhitelistedToken(value: string): boolean {
  return EXACT_HEX_HASH.test(value) || EXACT_UUID.test(value);
}

/**
 * v5.4 §4.3: High-confidence secret prefix and assignment regex redaction only.
 * Explicitly avoids blind entropy checks so 40/64-char git SHAs, content hashes,
 * and standard UUIDs are preserved verbatim.
 */
export function redactSensitiveText(input: string): string {
  if (!input) return input;
  let out = input.replace(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");

  for (const re of PREFIX_PATTERNS) {
    out = out.replace(re, (match) => (isWhitelistedToken(match) ? match : "[REDACTED_SECRET]"));
  }

  out = out.replace(BEARER_RE, (full, prefix: string, token: string) => {
    if (isWhitelistedToken(token)) return full;
    return `${prefix}[REDACTED_TOKEN]`;
  });

  out = out.replace(ENV_SECRET_RE, (full, prefix: string, quote: string, val: string) => {
    const trimmed = val.trim();
    if (!trimmed || isWhitelistedToken(trimmed) || trimmed.startsWith("[REDACTED")) return full;
    return `${prefix}${quote}[REDACTED_SECRET]${quote}`;
  });

  return out;
}
