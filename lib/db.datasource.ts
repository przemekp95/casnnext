import { DataSource } from 'typeorm';
import { AuthorSchema } from './entities/Author';
import { AnalysisSchema } from './entities/Analysis';
import { IssueCollectionSchema } from './entities/IssueCollection';
import { InitialSetup1736424470000 } from '../migrations/1736424470000-InitialSetup';
import { AddCmsReadModel1736424470002 } from '../migrations/1736424470002-AddCmsReadModel';
import { AddStructuredAuthorNames1736424470003 } from "../migrations/1736424470003-AddStructuredAuthorNames";

const isProduction = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

// Type for database configuration
interface DatabaseConfig {
  type: 'mysql' | 'sqlite';
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  database: string;
  synchronize: boolean;
  logging: boolean;
  dropSchema?: boolean;
  charset?: string;
  collation?: string;
}

// Support for DATABASE_URL environment variable (used in CI/testing)
const databaseUrl = process.env.DATABASE_URL;
let dbConfig: DatabaseConfig;

if (databaseUrl) {
  // Parse DATABASE_URL for connection details
  const url = new URL(databaseUrl);
  dbConfig = {
    type: 'mysql' as const,
    host: url.hostname,
    port: parseInt(url.port || '3306'),
    username: url.username,
    password: url.password,
    database: url.pathname.slice(1), // Remove leading slash
    synchronize: false, // Never synchronize - use migrations
    logging: !isProduction && !isTest,
    // Remove charset/collation to use MySQL defaults and avoid encoding conflicts
  };
} else if (isTest) {
  // Use MySQL for testing with test database
  dbConfig = {
    type: 'mysql' as const,
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '3306'),
    username: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'casn_test',
    synchronize: false, // Don't synchronize in tests - use migrations
    logging: false,
    dropSchema: false,
    // Remove charset/collation to use MySQL defaults and avoid encoding conflicts
  };
} else {
  // Fallback to individual environment variables
  dbConfig = {
    type: 'mysql' as const,
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '3306'),
    username: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'casn',
    synchronize: false, // Never synchronize - use migrations
    logging: !isProduction,
    // Remove charset/collation to use MySQL defaults and avoid encoding conflicts
  };
}

// Export default DataSource for TypeORM CLI
const migrationDataSource = new DataSource({
  ...dbConfig,
  entities: [AuthorSchema, AnalysisSchema, IssueCollectionSchema],
  migrations: [
    InitialSetup1736424470000,
    AddCmsReadModel1736424470002,
    AddStructuredAuthorNames1736424470003,
  ],
  subscribers: [],
});

export default migrationDataSource;
