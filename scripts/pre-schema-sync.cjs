// scripts/pre-schema-sync.cjs
//
// Runs before drizzle-kit push. A table that both drops and adds columns makes
// push ask "renamed or new?", which fails without a TTY and leaves the old schema.
// Dropping columns the schema no longer has first removes the question. See FORK.md.

const postgres = require("postgres").default

// Columns upstream removed. Their data is already gone in the release that dropped them.
const RETIRED_COLUMNS = [["app_settings", "encrypted_ptpimg_api_key"]]

async function main() {
  const sql = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} })
  try {
    for (const [table, column] of RETIRED_COLUMNS) {
      await sql`ALTER TABLE IF EXISTS ${sql(table)} DROP COLUMN IF EXISTS ${sql(column)}`
    }
  } finally {
    await sql.end()
  }
}

main().catch((err) => {
  console.error(`tracker-tracker | pre-schema-sync failed: ${err.message}`)
  process.exit(1)
})
