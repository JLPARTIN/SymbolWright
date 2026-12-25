import { createRequire } from 'node:module'
import type * as NodeSqlite from 'node:sqlite'

const require = createRequire(import.meta.url)

/**
 * Opens a `node:sqlite` database, loading the module on first use.
 *
 * A static import would stop the whole CLI from loading on Node versions without `node:sqlite`, so
 * `symbolwright doctor` could never report that Node itself needs upgrading.
 */
export function openSqliteDatabase(
  dbPath: string,
  options: NodeSqlite.DatabaseSyncOptions = {},
): NodeSqlite.DatabaseSync {
  const sqlite = require('node:sqlite') as typeof NodeSqlite
  return new sqlite.DatabaseSync(dbPath, options)
}
