/** @jest-environment node */

import { MysqlQueryRunner } from 'typeorm/driver/mysql/MysqlQueryRunner';
import { GET } from '@/app/api/analyses/route';
import { getInitializedDataSource } from '@/lib/db.server';

type SummaryPage = {
  items: Array<{ id: string; slug: string; publishedAt: string; author: { name: string } }>;
  nextCursor: string | null;
};

const get = (query = '') => GET(new Request(`http://localhost/api/analyses${query}`));

describe('published analysis pages against the migrated database', () => {
  afterAll(async () => {
    const source = await getInitializedDataSource();
    await source.destroy();
  });

  it('keeps one database SELECT for 2 and 20 rows and retains the export contract', async () => {
    await getInitializedDataSource();
    const queries = jest.spyOn(MysqlQueryRunner.prototype, 'query');

    async function readPage(query: string, count: number) {
      queries.mockClear();
      const response = await get(query);
      expect(response.status).toBe(200);
      const page = await response.json() as SummaryPage;
      expect(page.items).toHaveLength(count);
      const statements = queries.mock.calls.map(([sql]) => sql);
      expect(statements).toHaveLength(1);
      expect(statements[0]).toMatch(/ORDER BY .* DESC LIMIT /);
      expect(statements[0]).not.toContain('contentMdx');
      expect(page.items.every(({ publishedAt, author }) => publishedAt && author?.name)).toBe(true);
      expect(page.items.every((item) => !('bodyText' in item))).toBe(true);
      return page;
    }

    try {
      const first = await readPage('?limit=2', 2);
      const large = await readPage('?limit=20', 20);
      expect(first.items).toEqual(large.items.slice(0, 2));
      expect(first.nextCursor).toBe(first.items[1].id);
      expect(first.nextCursor).not.toBeNull();
      const next = await readPage(`?limit=2&cursor=${first.nextCursor}`, 2);
      expect(next.items).toEqual(large.items.slice(2, 4));
      expect(large.items.map(({ id }) => Number(id))).toEqual(
        large.items.map(({ id }) => Number(id)).sort((left, right) => right - left),
      );
      expect((await get('?limit=51')).status).toBe(400);
      expect((await get('?cursor=invalid')).status).toBe(400);

      const response = await get();
      expect(response.status).toBe(200);
      const exported = await response.json();
      expect(exported.length).toBeGreaterThan(20);
      expect(exported).toContainEqual(expect.objectContaining({
        id: first.items[0].id,
        bodyText: expect.any(String),
      }));
    } finally {
      queries.mockRestore();
    }
  });
});
