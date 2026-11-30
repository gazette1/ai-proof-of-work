// Operator cleanup command. Prints one bounded batch of cleanup SQL with the
// current time and limit inlined, for review and then execution with Wrangler:
//   node scripts/cleanup-sql.ts --limit 500 > cleanup.sql
//   wrangler d1 execute <database-name> --remote --file cleanup.sql
// The same statements run opportunistically in the app (25 rows per batch).

import { CLEANUP_SQL } from "../kernel/store-d1.ts";
import { isMain } from "../node/demo-loader.ts";

export function cleanupSql(now: number, limit: number): string {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new Error("invalid arguments");
  return (
    CLEANUP_SQL.map((sql) => {
      let i = 0;
      return `${sql.replace(/\?/g, () => String(i++ === 0 ? now : limit)).replace(/\s+/g, " ")};`;
    }).join("\n") + "\n"
  );
}

if (isMain(import.meta.url)) {
  const i = process.argv.indexOf("--limit");
  const limit = Number(i >= 0 ? process.argv[i + 1] : "500");
  process.stdout.write(cleanupSql(Date.now(), limit));
}
