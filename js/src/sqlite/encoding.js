import { check } from './engine'

// 官方 WASM 的 OMIT_UTF16 同时去掉了编码查询。此构建只能使用 UTF-8。
// 注册只读同名虚表，让 SQLite 自己处理别名、连接、筛选和用户表遮蔽。
export function installEncoding(connection) {
  const { db, sqlite } = connection
  const { capi: c, vtab } = sqlite
  if (!c.sqlite3_compileoption_used('OMIT_UTF16')) return
  const done = new Set()
  const module = vtab.setupModule({
    catchExceptions: true,
    methods: {
      xConnect(database, aux, count, args, out) {
        const rc = c.sqlite3_declare_vtab(database, 'CREATE TABLE x(encoding)')
        if (rc) return rc
        vtab.xVtab.create(out)
      },
      xDisconnect(table) {
        vtab.xVtab.dispose(table)
      },
      xBestIndex() {},
      xOpen(table, out) {
        vtab.xCursor.create(out)
      },
      xClose(cursor) {
        done.delete(cursor)
        vtab.xCursor.dispose(cursor)
      },
      xFilter(cursor) {
        const decision = connection.authorize(0, c.SQLITE_PRAGMA, 'encoding', null, null, null)
        if (decision === c.SQLITE_IGNORE) done.add(cursor)
        else if (decision === c.SQLITE_OK) done.delete(cursor)
        else return c.SQLITE_AUTH
      },
      xNext(cursor) {
        done.add(cursor)
      },
      xEof(cursor) {
        return Number(done.has(cursor))
      },
      xColumn(cursor, context) {
        c.sqlite3_result_text(context, 'UTF-8', -1, c.SQLITE_TRANSIENT)
      },
      xRowid(cursor, out) {
        vtab.xRowid(out, 1n)
      },
    },
  })
  connection.encodingModule = module
  check(sqlite, db, c.sqlite3_create_module(db, 'pragma_encoding', module, 0))
}
