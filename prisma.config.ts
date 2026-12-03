import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// The native Prisma migration engine uses different TLS parameters than pg.
function prismaCliUrl(value: string | undefined) {
  if (!value || !URL.canParse(value)) return value;
  const url = new URL(value);
  const ca = url.searchParams.get('sslrootcert');
  const schema = process.env.TC_SKILLS_DATABASE_SCHEMA;
  if (schema) url.searchParams.set('schema', schema);
  if (url.searchParams.get('sslmode') === 'verify-full' && ca) {
    url.searchParams.set('sslmode', 'require');
    url.searchParams.set('sslaccept', 'strict');
    url.searchParams.set('sslcert', ca);
    url.searchParams.delete('sslrootcert');
  } else if (!schema) {
    return value;
  }
  return url.toString();
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: { url: prismaCliUrl(process.env.TC_SKILLS_DATABASE_URL) },
});
