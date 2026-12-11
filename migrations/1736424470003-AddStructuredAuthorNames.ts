import { TableColumn, type MigrationInterface, type QueryRunner } from "typeorm";

export class AddStructuredAuthorNames1736424470003 implements MigrationInterface {
  name = "AddStructuredAuthorNames1736424470003";

  async up(queryRunner: QueryRunner): Promise<void> {
    // Production may already have these fields from Directus. Preserve their values.
    for (const name of ["authorTitle", "firstName", "lastName", "titleAfterName"]) {
      if (!(await queryRunner.hasColumn("Author", name))) {
        await queryRunner.addColumn("Author", new TableColumn({
          name, type: "varchar", length: "255", isNullable: true,
        }));
      }
    }
    await queryRunner.query("ALTER TABLE `Author` ALTER COLUMN `name` SET DEFAULT '', ALTER COLUMN `displayName` SET DEFAULT ''");
  }

  async down(): Promise<void> {
    throw new Error("Structured author names may contain editorial data. Restore a verified backup to revert this migration.");
  }
}
