const fs = require('fs')
const path = require('path')
const initSqlJs = require('sql.js')

;(async () => {
  const SQL = await initSqlJs({
    locateFile: (f) => path.join('node_modules/sql.js/dist', f),
  })
  const dbPath = process.argv[2]
  if (!fs.existsSync(dbPath)) {
    console.log('DB FILE MISSING:', dbPath)
    process.exit(1)
  }
  const db = new SQL.Database(new Uint8Array(fs.readFileSync(dbPath)))
  const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
  const names = tables[0] ? tables[0].values.map((v) => v[0]) : []
  console.log('tables(' + names.length + '):', names.join(', '))
  const idx = db.exec("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
  console.log('indexes(' + (idx[0] ? idx[0].values.length : 0) + '):', (idx[0] ? idx[0].values.map((v) => v[0]) : []).join(', '))
  for (const t of ['accounting_subjects', 'accounts', 'app_settings', 'transactions', 'journal_entries']) {
    if (!names.includes(t)) { console.log(t + ' = MISSING'); continue }
    const c = db.exec(`SELECT COUNT(*) FROM ${t}`)
    console.log(t + ' rows =', c[0].values[0][0])
  }
  const ver = db.exec('PRAGMA user_version')
  console.log('user_version =', ver[0] ? ver[0].values[0][0] : 'n/a')
  const fk = db.exec('PRAGMA foreign_keys')
  console.log('foreign_keys(pragma of this reader conn) =', fk[0] ? fk[0].values[0][0] : 'n/a')
})().catch((e) => { console.error(e); process.exit(1) })
