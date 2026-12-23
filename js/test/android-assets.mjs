import { execFileSync } from 'node:child_process'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from './npm-project.mjs'
import packet from 'dns-packet'

const root = join(process.argv[2], 'npm-fixture')
await mkdir(root, { recursive: true })
const { modules, notices } = await projectFiles()
await writeFile(join(root, 'project.json'), JSON.stringify(modules))
await writeFile(join(root, 'NOTICE.txt'), notices.join('\n\n'))
execFileSync(process.execPath, ['bundle.mjs', 'test/entry.ts', join(root, 'entry.cjs')])
await cp('test/contracts', join(process.argv[2], 'contracts'), { recursive: true })
await cp('test/audit/snapshot.cjs', join(process.argv[2], 'audit/snapshot.cjs'))

const name = 'example.test'
const records = [
  [1, 'A', '192.0.2.42'],
  [15, 'MX', { preference: 10, exchange: 'mail.example.test' }],
  [16, 'TXT', ['one', 'two']],
  [33, 'SRV', { priority: 1, weight: 2, port: 443, target: 'app.example.test' }],
  [6, 'SOA', { mname: 'ns.example.test', rname: 'hostmaster.example.test', serial: 1, minimum: 10 }],
]
for (const [code, type] of [...records, [255, 'ANY']]) {
  const answers = records.filter(item => type === 'ANY' || item[1] === type)
    .map(([, type, data]) => ({ name, type, data, ttl: 30 }))
  await writeFile(join(process.argv[2], 'audit', 'dns-' + code + '.bin'),
    packet.encode({ type: 'response', questions: [{ name, type }], answers }))
}
