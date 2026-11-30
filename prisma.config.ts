import 'dotenv/config';
import { defineConfig } from 'prisma/config';

let databaseUrl = process.env.TC_SKILLS_DATABASE_URL;
if (databaseUrl && process.env.TC_SKILLS_DATABASE_SCHEMA) {
  const url = new URL(databaseUrl);
  url.searchParams.set('schema', process.env.TC_SKILLS_DATABASE_SCHEMA);
  databaseUrl = url.href;
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: { url: databaseUrl },
});
