import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from './npm-project.mjs'
import packet from 'dns-packet'
import { createHash, createHmac, generateKeyPairSync, getHashes, sign } from 'node:crypto'
import exchange from './audit/key-exchange.cjs'
import { request as signedRequest } from './audit/rsa-fixture.cjs'
import synchronousModules from './audit/module-sync.cjs'
import workspace from './audit/workspace.cjs'
import readRelease from './audit/release.cjs'

const root = join(process.argv[2], 'npm-fixture')
await mkdir(root, { recursive: true })
const { modules, notices } = await projectFiles()
await writeFile(join(root, 'project.json'), JSON.stringify(modules))
await writeFile(join(root, 'module-sync.json'), JSON.stringify(synchronousModules))
await writeFile(join(root, 'NOTICE.txt'), notices.join('\n\n'))
execFileSync(process.execPath, ['bundle.mjs', 'test/entry.ts', join(root, 'entry.cjs')])
await cp('test/contracts', join(process.argv[2], 'contracts'), { recursive: true })
await cp('test/host-contracts', join(process.argv[2], 'host-contracts'), { recursive: true })
await cp('test/process-exit', join(process.argv[2], 'process-exit'), { recursive: true })
await cp('test/audit/snapshot.cjs', join(process.argv[2], 'audit/snapshot.cjs'))
await cp('test/audit/release.cjs', join(process.argv[2], 'audit/release.cjs'))
await writeFile(join(process.argv[2], 'audit/release.json'), JSON.stringify(readRelease()))
await cp('test/audit/addon.cjs', join(process.argv[2], 'audit/addon.cjs'))
await cp('test/audit/supplement.cjs', join(process.argv[2], 'audit/supplement.cjs'))
await cp('test/audit/histograms.cjs', join(process.argv[2], 'audit/histograms.cjs'))
await cp('test/audit/key-exchange.cjs', join(process.argv[2], 'audit/key-exchange.cjs'))
await cp('test/audit/rsa.cjs', join(process.argv[2], 'audit/rsa.cjs'))
await cp('test/audit/tls-export.cjs', join(process.argv[2], 'audit/tls-export.cjs'))
await cp('test/audit/tls-identity.cjs', join(process.argv[2], 'audit/tls-identity.cjs'))
await cp('test/audit/tls-resume.cjs', join(process.argv[2], 'audit/tls-resume.cjs'))
await cp('test/audit/http-exchange.cjs', join(process.argv[2], 'audit/http-exchange.cjs'))
await cp('test/audit/http-stream.cjs', join(process.argv[2], 'audit/http-stream.cjs'))
await cp('test/audit/http-upload.cjs', join(process.argv[2], 'audit/http-upload.cjs'))
await cp('test/audit/fetch-failures.cjs', join(process.argv[2], 'audit/fetch-failures.cjs'))
await cp('test/audit/dns-wire.cjs', join(process.argv[2], 'audit/dns-wire.cjs'))
await cp('test/audit/process-control.cjs', join(process.argv[2], 'audit/process-control.cjs'))
await writeFile(join(process.argv[2], 'audit/workspace.json'), JSON.stringify(workspace))
await writeFile(join(process.argv[2], 'audit/request.json'), JSON.stringify(signedRequest()))
const fixtures = await exchange(createRequire(import.meta.url))
await writeFile(join(process.argv[2], 'audit/key-exchange.json'), JSON.stringify(fixtures))
const vectors = Object.fromEntries(getHashes().map(name => {
  const hash = createHash(name).update('Node.js 中文用例').digest('hex')
  let mac = null
  try {
    mac = createHmac(name, 'interop').update('Node.js 中文用例').digest('hex')
  } catch {
    // 原生提供程序不接受可变输出摘要作为 HMAC 算法。
  }
  return [name, { hash, mac }]
}))
await writeFile(join(process.argv[2], 'audit/digests.json'), JSON.stringify(vectors))
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const signatures = Array.from({ length: 16 }, () => sign('sha256', Buffer.from('Node.js Android'), pair.privateKey).toString('hex'))
await writeFile(join(process.argv[2], 'audit/signatures.json'), JSON.stringify({
  key: pair.publicKey.export({ format: 'jwk' }), signatures,
}))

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
