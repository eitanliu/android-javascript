import { execFileSync } from 'node:child_process'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from './npm-project.mjs'

const root = join(process.argv[2], 'npm-fixture')
await mkdir(root, { recursive: true })
const { modules, notices } = await projectFiles()
await writeFile(join(root, 'project.json'), JSON.stringify(modules))
await writeFile(join(root, 'NOTICE.txt'), notices.join('\n\n'))
execFileSync(process.execPath, ['bundle.mjs', 'test/entry.ts', join(root, 'entry.cjs')])
await cp('test/contracts', join(process.argv[2], 'contracts'), { recursive: true })
await cp('test/audit/snapshot.cjs', join(process.argv[2], 'audit/snapshot.cjs'))
