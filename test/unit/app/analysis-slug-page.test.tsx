import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { AnalysisDetail, AnalysisRow } from '@/types/analysis';
import { getAnalyses, getAnalysisBySlug } from '@/lib/analyses';
import { notFound } from 'next/navigation';
import { normalizeCmsMdxMediaPaths } from '@/lib/cms/mdx-media';
import Page, { generateMetadata, generateStaticParams } from '@/app/analizy/[slug]/page';

jest.mock('@/lib/analyses', () => ({
  getAnalyses: jest.fn(),
  getAnalysisBySlug: jest.fn(),
}));

jest.mock('@/lib/cms/mdx-media', () => ({
  normalizeCmsMdxMediaPaths: jest.fn((value: string) => value.replace('/uploads/', '/cms/uploads/')),
}));

jest.mock('@/lib/server/related-analyses', () => ({
  getRelatedAnalysesBySlug: jest.fn().mockResolvedValue(null),
}));

jest.mock('next/script', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('@/components/mdx/MDXContent', () => ({
  __esModule: true,
  default: ({ source }: { source: string }) => <div data-testid="mdx-source">{source}</div>,
}));

jest.mock('next/navigation', () => ({
  notFound: jest.fn(() => 'NOT_FOUND'),
}));

const mockedGetAnalyses = getAnalyses as jest.MockedFunction<typeof getAnalyses>;
const mockedGetAnalysisBySlug = getAnalysisBySlug as jest.MockedFunction<typeof getAnalysisBySlug>;
const mockedNotFound = notFound as jest.MockedFunction<typeof notFound>;
const mockedNormalizeCmsMdxMediaPaths =
  normalizeCmsMdxMediaPaths as jest.MockedFunction<typeof normalizeCmsMdxMediaPaths>;

const createAnalysisRow = (overrides: Partial<AnalysisRow>): AnalysisRow => ({
  id: '1',
  title: 'Analiza testowa',
  slug: 'analiza-testowa',
  authorId: '1',
  ...overrides,
});

const createAnalysisDetail = (overrides: Partial<AnalysisDetail>): AnalysisDetail => ({
  id: '1',
  title: 'Analiza testowa',
  slug: 'analiza-testowa',
  ...overrides,
});

describe('app/analizy/[slug]/page', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('generateStaticParams returns slugs from analyses', async () => {
    mockedGetAnalyses.mockResolvedValueOnce([
      createAnalysisRow({ id: '1', title: 'A-1', slug: 'a-1' }),
      createAnalysisRow({ id: '2', title: 'A-2', slug: 'a-2' }),
    ]);

    const result = await generateStaticParams();
    expect(result).toEqual([{ slug: 'a-1' }, { slug: 'a-2' }]);
  });

  it('generateStaticParams returns empty list on provider failure', async () => {
    mockedGetAnalyses.mockRejectedValueOnce(new Error('DB unavailable'));

    const result = await generateStaticParams();
    expect(result).toEqual([]);
  });

  it('generateMetadata returns not-found metadata when article is missing', async () => {
    mockedGetAnalysisBySlug.mockResolvedValueOnce(null);

    const result = await generateMetadata({ params: Promise.resolve({ slug: 'missing' }) });

    expect(result).toEqual({
      title: 'Nie znaleziono artykułu - Centrum Analiz Służby Niepodległej',
      description: 'Artykuł nie został znaleziony.',
    });
  });

  it('generateMetadata builds article metadata from analysis', async () => {
    mockedGetAnalysisBySlug.mockResolvedValueOnce(
      createAnalysisDetail({
        slug: 'testowa-analiza',
        title: 'Testowa analiza',
        author: { name: 'Jan Kowalski', bio: 'Ekspert CASN' },
      }),
    );

    const result = await generateMetadata({ params: Promise.resolve({ slug: 'testowa-analiza' }) });

    const openGraph = result.openGraph as { authors?: string[] } | undefined;
    const alternates = result.alternates as { canonical?: string } | undefined;

    expect(result.title).toBe('Testowa analiza - Centrum Analiz Służby Niepodległej');
    expect(result.description).toBe('Testowa analiza - Ekspert CASN');
    expect(openGraph?.authors).toEqual(['Jan Kowalski']);
    expect(alternates?.canonical).toBe('https://casn.pl/analizy/testowa-analiza');
  });

  it('generateMetadata prefers MDX frontmatter fields for SEO', async () => {
    mockedGetAnalysisBySlug.mockResolvedValueOnce(
      createAnalysisDetail({
        slug: 'frontmatter-analiza',
        title: 'Baza tytułu',
        description: 'Opis z bazy',
        lead: 'Lead z bazy',
        category: 'energetyka',
        author: { name: 'Jan Kowalski' },
        contentMdx: `---
title: "Frontmatter {{analysisTitle}}"
description: "Opis z frontmatter"
date: "2025-11-15"
category: "geopolityka"
keywords:
  - suwerenność
  - strategia
image: "/images/og-frontmatter.webp"
---
# Nagłówek

Treść wpisu.`,
      }),
    );

    const result = await generateMetadata({ params: Promise.resolve({ slug: 'frontmatter-analiza' }) });

    const openGraph = result.openGraph as
      | {
          title?: string;
          description?: string;
          images?: Array<{ url?: string }>;
          section?: string;
          publishedTime?: string;
        }
      | undefined;
    const twitter = result.twitter as { images?: string[] } | undefined;

    expect(result.title).toBe('Frontmatter Baza tytułu - Centrum Analiz Służby Niepodległej');
    expect(result.description).toBe('Opis z frontmatter');
    expect(result.keywords).toEqual(expect.arrayContaining(['suwerenność', 'strategia', 'geopolityka']));
    expect(openGraph?.description).toBe('Opis z frontmatter');
    expect(openGraph?.section).toBe('geopolityka');
    expect(openGraph?.publishedTime).toContain('2025-11-15');
    expect(openGraph?.images?.[0]?.url).toBe('https://casn.pl/images/og-frontmatter.webp');
    expect(twitter?.images).toEqual(['https://casn.pl/images/og-frontmatter.webp']);
  });

  it('generateMetadata falls back to site defaults on unexpected error', async () => {
    mockedGetAnalysisBySlug.mockRejectedValueOnce(new Error('Unexpected failure'));

    const result = await generateMetadata({ params: Promise.resolve({ slug: 'boom' }) });

    expect(result).toEqual({
      title: 'Centrum Analiz Służby Niepodległej',
      description: 'Analizy polityki i społeczeństwa',
    });
  });

  it('Page calls notFound when slug is missing', async () => {
    const result = await Page({ params: Promise.resolve({ slug: '' }) });
    expect(mockedNotFound).toHaveBeenCalled();
    expect(result).toBe('NOT_FOUND');
  });

  it('Page calls notFound when analysis does not exist', async () => {
    mockedGetAnalysisBySlug.mockResolvedValueOnce(null);

    const result = await Page({ params: Promise.resolve({ slug: 'unknown' }) });

    expect(mockedNotFound).toHaveBeenCalled();
    expect(result).toBe('NOT_FOUND');
  });

  it('Page renders analysis and normalizes CMS media paths before MDX rendering', async () => {
    mockedGetAnalysisBySlug.mockResolvedValueOnce(
      createAnalysisDetail({
        id: '42',
        slug: 'test',
        title: 'Baza tytułu',
        lead: 'Lead bazowy',
        description: 'Opis',
        date: '2025-01-02',
        category: 'geo',
        author: {
          name: 'Anna Autor',
          slug: 'anna',
          bio: 'Bio autorki',
        },
        contentMdx: `---
title: "Artykuł {{analysisTitle}}"
lead: "Lead {{authorName}}"
author: "{{authorName}}"
date: 2026-03-04
---
![Obraz](/uploads/cms.png)
`,
      }),
    );

    const jsx = await Page({ params: Promise.resolve({ slug: 'test' }) });
    render(jsx as ReactNode);

    const title = 'Artykuł Baza tytułu';
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeVisible();
    expect(screen.getByRole('article').firstElementChild).toBe(
      screen.getByRole('heading', { level: 2, name: title }),
    );
    expect(screen.queryByText('Lead Anna Autor')).not.toBeInTheDocument();
    expect(screen.queryByText('Nawigacja:')).not.toBeInTheDocument();
    expect(screen.queryByText('Autor artykułu:')).not.toBeInTheDocument();
    const author = screen.getByRole('link', { name: 'Anna Autor' });
    expect(author).toHaveAttribute('href', '/autor/anna');
    expect(author.closest('p')).toHaveTextContent('2026');
    expect(screen.getByTestId('mdx-source')).toHaveTextContent('/cms/uploads/cms.png');
    expect(mockedNormalizeCmsMdxMediaPaths).toHaveBeenCalled();
  });

  it.each([
    ['2025-12-11', 'Wstęp'],
    ['2026-12-11', '# Analiza testowa\n\nWstęp'],
  ])('preserves the existing body for %s without adding a title', async (date, contentMdx) => {
    mockedGetAnalysisBySlug.mockResolvedValueOnce(
      createAnalysisDetail({ date, contentMdx, author: { name: 'Jan' } }),
    );
    render(await Page({ params: Promise.resolve({ slug: 'test' }) }) as ReactNode);
    expect(screen.getByRole('article').firstElementChild).toBe(screen.getByTestId('mdx-source'));
    expect(screen.queryByRole('link', { name: 'Jan' })).not.toBeInTheDocument();
    expect(screen.getByText('Jan')).toBeVisible();
  });
});
