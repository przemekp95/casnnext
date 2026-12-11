import type { AuthorNameFields } from "@/lib/entities/Author";

type AuthorLike = {
  slug?: string | null;
  name?: string | null;
  displayName?: string | null;
  img?: string | null;
};

export const DOMANSKA_CANONICAL_NAME = "prof. Agnieszka Domańska";
export const DOMANSKA_CANONICAL_IMAGE = "/images/Domanska.png";
export const BALCEROWSKI_CANONICAL_IMAGE = "/images/placeholder.png";
export const MASIOR_CANONICAL_NAME = "adw. dr Michał Masior";

function normalizeAcademicTitleCase(
  value: string | null | undefined
): string | null | undefined {
  if (typeof value !== "string") return value;

  const compact = value.trim().replace(/\s+/g, " ");

  return compact
    .replace(/\bdr\.?(?=\s)/gi, "dr")
    .replace(/\badw\.?(?=\s)/gi, "adw.")
    .replace(/\bprof\.?(?=\s)/gi, "prof.");
}

function normalizeToken(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function hasAuthorToken(author: AuthorLike, token: string): boolean {
  const haystack = [
    normalizeToken(author.slug),
    normalizeToken(author.name),
    normalizeToken(author.displayName),
  ].join(" ");

  return haystack.includes(token);
}

function formatAuthorSignature(fields: AuthorNameFields): string | undefined {
  const firstName = fields.firstName?.trim();
  const lastName = fields.lastName?.trim();
  if (!firstName || !lastName) return undefined;

  const title = fields.authorTitle?.trim().toLowerCase();
  const suffix = fields.titleAfterName?.trim().replace(/^,\s*/, "");
  const signature = [title, firstName, lastName].filter(Boolean).join(" ");
  return suffix ? `${signature}, ${suffix}` : signature;
}

export function applyAuthorCanonicalOverrides<T extends AuthorLike>(
  author: T,
  fields: AuthorNameFields = {},
): T {
  const next = { ...author };

  next.name = normalizeAcademicTitleCase(next.name);
  next.displayName = normalizeAcademicTitleCase(next.displayName);

  const isDomanska = hasAuthorToken(next, "domanska");
  if (isDomanska) next.img = DOMANSKA_CANONICAL_IMAGE;

  if (hasAuthorToken(next, "balcerowski")) {
    next.img = BALCEROWSKI_CANONICAL_IMAGE;
  }

  const legacyOverride = isDomanska ? DOMANSKA_CANONICAL_NAME
    : hasAuthorToken(next, "masior") ? MASIOR_CANONICAL_NAME : undefined;
  const signature = formatAuthorSignature(fields) ?? legacyOverride ?? (next.displayName || next.name);

  if (signature) {
    next.name = signature;
    if ("displayName" in author || legacyOverride) next.displayName = signature;
  }

  next.name = normalizeAcademicTitleCase(next.name);
  next.displayName = normalizeAcademicTitleCase(next.displayName);

  return next;
}
