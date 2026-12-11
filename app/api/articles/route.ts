export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { unstable_cache } from "next/cache";
import { AppDataSource, isDatabaseConfigured } from "@/lib/db.server";
import { getInitializedDataSource } from "@/lib/db.shared";
import { AnalysisSchema } from "@/lib/entities";
import { applyAuthorCanonicalOverrides } from "@/lib/server/author-overrides";

type ArticleRow = {
  id: number | string;
  title: string;
  slug: string;
  authorId: number | string;
  author_name: string | null;
  author_slug: string | null;
};

type ArticleRawRow = ArticleRow & {
  author_displayName?: string | null;
  author_authorTitle?: string | null;
  author_firstName?: string | null;
  author_lastName?: string | null;
  author_titleAfterName?: string | null;
};

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function isArticleIdentifier(value: unknown): value is number | string {
  return typeof value === "number" || typeof value === "string";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function toArticleResponse(value: unknown): ArticleRow {
  if (typeof value !== "object" || value === null) {
    throw new Error("Invalid article record");
  }

  const row = value as Record<string, unknown>;
  const { id, title, slug, authorId, author_name, author_slug } = row;
  if (
    !isArticleIdentifier(id) ||
    typeof title !== "string" ||
    typeof slug !== "string" ||
    !isArticleIdentifier(authorId) ||
    !isNullableString(author_name) ||
    !isNullableString(author_slug)
  ) {
    throw new Error("Invalid article record");
  }

  return {
    id,
    title,
    slug,
    authorId,
    author_name,
    author_slug,
  };
}

function responseWithCache(payload: unknown, status = 200) {
  return NextResponse.json(payload, {
    status,
    headers: {
      "Cache-Control": "public, s-maxage=300, stale-while-revalidate=600",
      "CDN-Cache-Control": "max-age=300",
    },
  });
}

async function readLegacyArticles(): Promise<ArticleRow[]> {
  if (!isDatabaseConfigured() || !AppDataSource) return [];
  if (!AppDataSource.isInitialized) {
    await getInitializedDataSource(AppDataSource);
  }

  const data = await AppDataSource.getRepository(AnalysisSchema)
    .createQueryBuilder("analysis")
    .leftJoin("Author", "author", "author.id = analysis.authorId")
    .select([
      "analysis.id AS id",
      "analysis.title AS title",
      "analysis.slug AS slug",
      "analysis.authorId AS authorId",
      "author.name AS author_name",
      "author.slug AS author_slug",
      "author.displayName AS author_displayName",
      "author.authorTitle AS author_authorTitle",
      "author.firstName AS author_firstName",
      "author.lastName AS author_lastName",
      "author.titleAfterName AS author_titleAfterName",
    ])
    .where("analysis.publishedAt IS NOT NULL")
    .orderBy("analysis.id", "DESC")
    .getRawMany<ArticleRawRow>();

  return data.map((record) => {
    const row = toArticleResponse(record);
    const author = applyAuthorCanonicalOverrides({
      slug: row.author_slug,
      name: record.author_displayName || row.author_name,
    }, {
      authorTitle: record.author_authorTitle,
      firstName: record.author_firstName,
      lastName: record.author_lastName,
      titleAfterName: record.author_titleAfterName,
    });
    return { ...row, author_name: author.name ?? row.author_name };
  });
}

const getLegacyArticles = typeof unstable_cache === "function" && process.env.NODE_ENV !== "test"
  ? unstable_cache(readLegacyArticles, ["articles"], { revalidate: 300, tags: ["articles"] })
  : readLegacyArticles;

export async function GET() {
  try {
    if (process.env.NEXT_PHASE === "phase-production-build") {
      return responseWithCache([]);
    }

    const articles = await getLegacyArticles();
    return responseWithCache(articles);
  } catch (error) {
    console.error("Articles API error:", errorMessage(error));
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST() {
  return NextResponse.json(
    { error: "Method not allowed" },
    { status: 405, headers: { Allow: "GET" } }
  );
}
