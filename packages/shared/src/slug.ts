export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function sanitizeSlug(raw: string): string {
  const input = raw.trim();
  if (input.includes("..") || input.includes("/") || input.includes("\\")) {
    throw new Error(`Invalid slug: path traversal characters are forbidden (${raw})`);
  }
  const normalized = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  if (!SLUG_PATTERN.test(normalized)) {
    throw new Error(`Invalid slug after normalization: ${raw}`);
  }
  return normalized;
}
