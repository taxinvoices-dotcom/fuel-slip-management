import { config as loadDotenv } from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../apps/api/src/db/migrate.ts';

loadDotenv({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../.env') });

/**
 * WHY: npm run db:migrate is the command from the scaffold. It now applies the SQL files,
 * and down is an argument so a check can migrate up, down, and up again without a second script.
 * The database URL is read here and never printed, because it contains the local password.
 */
const argument = process.argv[2];
const direction =
  argument === undefined || argument === 'up' ? 'up' : argument === 'down' ? 'down' : null;

if (!direction) {
  console.error('Usage: npm run db:migrate [up|down]');
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is missing. Copy .env.example to .env.');
  process.exit(1);
}

await runMigrations(databaseUrl, direction, (message) => {
  console.log(message);
});
