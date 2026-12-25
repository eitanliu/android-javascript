import { test } from 'node:test'
import { cases } from './conformance.mjs'

for (const kind of ['memory', 'jsonl', 'sqlite', 'store', 'env', 'polling']) {
  for (const item of cases(kind)) {
    // 原生进程逐项执行官方存储与执行环境一致性检查，每项使用独立的新目录。
    test(kind + ' ' + item.name, { timeout: item.timeoutMs ?? 30000 }, item.run)
  }
}
