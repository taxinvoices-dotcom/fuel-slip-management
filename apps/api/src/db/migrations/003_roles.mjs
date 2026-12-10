/**
 * WHY: CREATE ROLE and DROP ROLE cannot run inside a transaction block.
 * node-pg-migrate wraps a .sql file in one transaction, so this file steps out of that
 * transaction and then runs the role statements. The tables stay in SQL files.
 */

const upSql = `
-- WHY: fuel_migrator owns the tables and is the only role that runs migrations. NOLOGIN keeps the password out of this file; production sets LOGIN and a password in the host secret store.
CREATE ROLE fuel_migrator NOLOGIN;

-- WHY: fuel_app is the role the API connects as. It is not the owner, so dropping a table is not among its rights.
CREATE ROLE fuel_app NOLOGIN;
`;

const downSql = `
DROP ROLE fuel_app;
DROP ROLE fuel_migrator;
`;

export function up(pgm) {
  pgm.noTransaction();
  pgm.sql(upSql);
}

export function down(pgm) {
  pgm.noTransaction();
  pgm.sql(downSql);
}
