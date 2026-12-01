import { PrismaPg } from '@prisma/adapter-pg';

export function createPostgresAdapter(connectionString: string | undefined, configuredSchema?: string): PrismaPg {
  if (!connectionString) {
    throw new Error('A PostgreSQL connection URL is required');
  }
  const schema = configuredSchema || new URL(connectionString).searchParams.get('schema') || undefined;
  return new PrismaPg({ connectionString }, { schema });
}
