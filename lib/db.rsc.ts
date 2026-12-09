import "server-only";

import type { DataSource } from "typeorm";
import { getInitializedDataSource } from "./db.shared";

export const createRscDataSource = getInitializedDataSource;

export async function executeRscQuery<T>(
  query: (dataSource: DataSource) => Promise<T>,
): Promise<T> {
  return query(await getInitializedDataSource());
}
