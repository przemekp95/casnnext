/** @jest-environment node */

import { getAuthorBySlug, getAuthors } from "@/lib/server/authors";
import { getAnalyses, getAnalysisBySlug } from "@/lib/server/analyses";
import { executeRscQuery } from "@/lib/db.rsc";

jest.mock("@/lib/db.rsc", () => ({
  executeRscQuery: jest.fn(),
}));

describe("server DB content model behavior", () => {
  const executeRscQueryMock = executeRscQuery as jest.MockedFunction<typeof executeRscQuery>;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.NEXT_PHASE;
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("short-circuits to empty/null during production build phase", async () => {
    process.env.NEXT_PHASE = "phase-production-build";

    const authors = await getAuthors();
    const author = await getAuthorBySlug("any-author");
    const analyses = await getAnalyses();
    const analysis = await getAnalysisBySlug("any-analysis");

    expect(authors).toEqual([]);
    expect(author).toBeNull();
    expect(analyses).toEqual([]);
    expect(analysis).toBeNull();
    expect(executeRscQueryMock).not.toHaveBeenCalled();
  });

  it("returns authors from the database and applies canonical overrides", async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 1,
        slug: "domanska",
        name: "Dr Aldona Domańska",
        displayName: "Dr Aldona Domańska",
        img: "/images/wrong.png",
        bio: "Bio",
        sourceHash: "hash-1",
      },
    ]);

    executeRscQueryMock.mockImplementation(async (queryFn) =>
      queryFn({ getRepository: jest.fn().mockReturnValue({ find }) } as never)
    );

    const result = await getAuthors();

    expect(result).toEqual([
      {
        id: "1",
        slug: "domanska",
        name: "prof. Agnieszka Domańska",
        displayName: "prof. Agnieszka Domańska",
        img: "/images/Domanska.png",
        bio: "Bio",
        sourceHash: "hash-1",
      },
    ]);
  });

  it("uses structured names for author cards, profiles and analysis bylines", async () => {
    const primary = {
      id: 8, slug: "first", name: "Stary podpis", displayName: "Inny stary podpis",
      authorTitle: "Dr hab.", firstName: "Zofia Anna", lastName: "Świetlik", titleAfterName: "LL.M.",
    };
    const secondary = { id: 9, slug: "second", name: "Zofia Szymański", displayName: "Zofia Szymański" };
    const teammate = { id: 10, slug: "third", name: "Alicja Adamczyk, LL.M.", displayName: "Alicja Adamczyk, LL.M." };
    const authorRepository = {
      find: jest.fn().mockResolvedValue([primary, secondary, teammate]),
      findOne: jest.fn().mockResolvedValue(primary),
    };
    const analysisRepository = {
      find: jest.fn().mockResolvedValue([{ id: 41, slug: "analysis", title: "Analiza", authorId: 8, author: primary }]),
      findOne: jest.fn().mockResolvedValue({ id: 41, slug: "analysis", title: "Analiza", author: primary }),
    };
    executeRscQueryMock.mockImplementation(async (queryFn) => queryFn({
      getRepository: (entity: { options: { name: string } }) =>
        entity.options.name === "Author" ? authorRepository : analysisRepository,
    } as never));

    const signature = "dr hab. Zofia Anna Świetlik, LL.M.";
    const authors = await getAuthors();
    expect(authors.map(({ slug }) => slug)).toEqual(["third", "second", "first"]);
    expect(authors[2]).toMatchObject({ name: signature, displayName: signature });
    expect(authors[2]).not.toHaveProperty("authorTitle");
    expect((await getAuthorBySlug("first"))?.author.displayName).toBe(signature);
    expect((await getAnalyses())[0]?.author?.name).toBe(signature);
    expect((await getAnalysisBySlug("analysis"))?.author?.name).toBe(signature);
  });

  it("returns author detail with only published analyses from the database", async () => {
    const authorRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 7,
        slug: "jan-kowalski",
        name: "Jan Kowalski",
        displayName: "Jan Kowalski",
        img: "/images/jan.png",
        bio: "Biogram",
        sourceHash: "author-hash",
      }),
    };
    const analysisRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 10,
          title: "Analiza 1",
          slug: "analiza-1",
          authorId: 7,
          publishedAt: "2026-01-10",
          date: "2026-01-10",
          lead: "Lead 1",
          description: "Opis 1",
          contentMdx: "# Treść 1",
        },
        {
          id: 11,
          title: "Analiza 2",
          slug: "analiza-2",
          authorId: 7,
          publishedAt: "2026-01-11",
          date: "2026-01-11",
          lead: "Lead 2",
          description: "Opis 2",
          contentMdx: "# Treść 2",
        },
      ]),
    };

    executeRscQueryMock.mockImplementation(async (queryFn) =>
      queryFn({
        getRepository: jest
          .fn()
          .mockReturnValueOnce(authorRepo)
          .mockReturnValueOnce(analysisRepo),
      } as never)
    );

    const result = await getAuthorBySlug("jan-kowalski");

    expect(authorRepo.findOne).toHaveBeenCalledTimes(1);
    expect(analysisRepo.find).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      author: {
        id: "7",
        slug: "jan-kowalski",
        name: "Jan Kowalski",
        displayName: "Jan Kowalski",
        img: "/images/jan.png",
        bio: "Biogram",
        sourceHash: "author-hash",
      },
      analyses: [
        {
          id: "10",
          title: "Analiza 1",
          slug: "analiza-1",
          authorId: "7",
          publishedAt: "2026-01-10T00:00:00.000Z",
          excerpt: "Lead 1",
          bodyText: "",
          isPublished: true,
          date: "2026-01-10",
          lead: "Lead 1",
          description: "Opis 1",
        },
        {
          id: "11",
          title: "Analiza 2",
          slug: "analiza-2",
          authorId: "7",
          publishedAt: "2026-01-11T00:00:00.000Z",
          excerpt: "Lead 2",
          bodyText: "",
          isPublished: true,
          date: "2026-01-11",
          lead: "Lead 2",
          description: "Opis 2",
        },
      ],
    });
  });

  it("returns analyses from the database with DB-backed metadata fields", async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 21,
        title: "Analiza DB",
        slug: "analiza-db",
        authorId: 3,
        publishedAt: "2026-03-01",
        date: "2026-03-01",
        lead: "Lead",
        description: "Opis",
        category: "geopolityka",
        sourceHash: "analysis-hash",
        author: {
          id: 3,
          slug: "balcerowski",
          name: "Piotr Balcerowski",
          img: "/images/Balcerowski.png",
        },
      },
    ]);

    executeRscQueryMock.mockImplementation(async (queryFn) =>
      queryFn({ getRepository: jest.fn().mockReturnValue({ find }) } as never)
    );

    const result = await getAnalyses();

    expect(result).toEqual([
      {
        id: "21",
        title: "Analiza DB",
        slug: "analiza-db",
        authorId: "3",
        publishedAt: "2026-03-01T00:00:00.000Z",
        excerpt: "Lead",
        bodyText: "",
        isPublished: true,
        date: "2026-03-01",
        lead: "Lead",
        description: "Opis",
        category: "geopolityka",
        sourceHash: "analysis-hash",
        author: {
          id: "3",
          slug: "balcerowski",
          name: "Piotr Balcerowski",
          displayName: undefined,
          img: "/images/placeholder.png",
        },
      },
    ]);
  });

  it("returns analysis detail from the database with stored MDX", async () => {
    const findOne = jest.fn().mockResolvedValue({
      id: 31,
      title: "Analiza szczegółowa",
      slug: "analiza-szczegolowa",
      date: "2026-03-02",
      lead: "Lead",
      description: "Opis",
      category: "bezpieczeństwo",
      contentMdx: "# Treść",
      sourceHash: "detail-hash",
      author: {
        id: 8,
        slug: "jan-nowak",
        name: "Jan Nowak",
        img: "/images/jan.png",
        bio: "Bio autora",
      },
    });

    executeRscQueryMock.mockImplementation(async (queryFn) =>
      queryFn({ getRepository: jest.fn().mockReturnValue({ findOne }) } as never)
    );

    const result = await getAnalysisBySlug("analiza-szczegolowa");

    expect(result).toEqual({
      id: "31",
      title: "Analiza szczegółowa",
      slug: "analiza-szczegolowa",
      date: "2026-03-02",
      lead: "Lead",
      description: "Opis",
      category: "bezpieczeństwo",
      contentMdx: "# Treść",
      sourceHash: "detail-hash",
      author: {
        id: "8",
        slug: "jan-nowak",
        name: "Jan Nowak",
        img: "/images/jan.png",
        bio: "Bio autora",
      },
    });
  });

  it("falls back to mock legacy data when DB is unavailable", async () => {
    executeRscQueryMock.mockRejectedValue(new Error("db down"));

    const authors = await getAuthors();
    const analyses = await getAnalyses();
    const analysisKnownSlug = await getAnalysisBySlug("geopolityka-europy-srodkowej");
    const analysisUnknownSlug = await getAnalysisBySlug("missing-slug");

    expect(authors.length).toBeGreaterThan(0);
    expect(authors[0].slug).toBe("piotr-balcerowski");
    expect(analyses.length).toBeGreaterThan(0);
    expect(analysisKnownSlug?.slug).toBe("geopolityka-europy-srodkowej");
    expect(analysisUnknownSlug).toBeNull();
  });
});
