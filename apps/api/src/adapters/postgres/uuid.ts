/** @file uuid.ts @description Indexable parameters for canonical UUID lookups. @module postgres */
import { sql } from "drizzle-orm";

/** Preserve exact UUID text matching while letting PostgreSQL use the UUID index. */
export function canonicalUuid(value: string) {
  const canonical = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  return sql`${canonical.test(value) ? value : null}::uuid`;
}
