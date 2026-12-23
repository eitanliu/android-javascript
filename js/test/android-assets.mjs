import { execFileSync } from 'node:child_process'
import { copyFile, cp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(process.argv[2], 'npm-fixture')
const pkg = join(root, 'node_modules', 'ms')
await mkdir(pkg, { recursive: true })
for (const name of ['index.js', 'package.json', 'license.md']) {
  await copyFile(join('node_modules', 'ms', name), join(pkg, name))
}
execFileSync(process.execPath, ['bundle.mjs', 'test/entry.ts', join(root, 'entry.cjs')])
await cp('test/contracts', join(process.argv[2], 'contracts'), { recursive: true })
