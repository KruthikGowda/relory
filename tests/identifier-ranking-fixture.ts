import type { Database, Sql } from '../packages/storage/src/index.js';

// The comparison disables only the identifier bonus in the test database
// adapter. The real authorization, candidate selection and response code run.
export function lexicalBaseline(db: Database): Database {
  const wrap = (sql: Sql): Sql => ({
    query: (text, params) =>
      sql.query(
        text,
        text.includes('AS identifiers(ident)') && params ? [...params.slice(0, -1), []] : params,
      ),
  });
  return {
    query: wrap(db).query,
    transaction: (principal, fn) => db.transaction(principal, (sql) => fn(wrap(sql))),
    close: async () => {},
  };
}
