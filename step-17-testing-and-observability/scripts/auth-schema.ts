// Used only by Better Auth's CLI to write the D1 schema migration:
//   npx auth generate --config scripts/auth-schema.ts --output migrations/0001_better_auth.sql
//
// The CLI runs in Node.js and cannot reach D1, so it gets a SQLite dialect that never connects
// (Kysely's DummyDriver). It sees an empty database and writes CREATE TABLE statements for every
// table our plugins need. Nothing here runs in the Worker, and the secret below is not a secret.

import { DummyDriver, Kysely, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler } from "kysely";
import { createAuth } from "../src/auth/config";

const schemaOnlyDb = new Kysely({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

const refuse = () => {
  throw new Error("Not available while generating the schema.");
};

export const auth = createAuth({
  database: { db: schemaOnlyDb, type: "sqlite" },
  baseURL: "http://localhost:8787",
  secret: "schema-generation-only-not-a-real-secret-0000",
  memberships: { roleIn: refuse },
  fetchClientMetadataResource: refuse,
});
