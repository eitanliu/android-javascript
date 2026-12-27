import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// 使用现有 npm 锁中与 JS 驱动同版的 Android 程序，校验压缩包及其中的可执行文件。
const pkg = '@esbuild/android-arm64'
const { packages } = JSON.parse(await readFile('package-lock.json', 'utf8'))
const archive = packages['node_modules/' + pkg]
const driver = JSON.parse(await readFile('node_modules/esbuild/package.json', 'utf8'))
assert.equal(archive.version, driver.version)
const npm = join(dirname(process.execPath), process.platform === 'win32' ? '.' : '../lib', 'node_modules/npm/bin/npm-cli.js')
const work = await mkdtemp(join(tmpdir(), 'esbuild-android-'))
try {
  const name = execFileSync(process.execPath, [
    npm, 'pack', pkg + '@' + driver.version, '--ignore-scripts', '--silent', '--prefer-offline', '--pack-destination', work,
  ], { encoding: 'utf8' }).trim()
  const data = await readFile(join(work, name))
  assert.equal('sha512-' + createHash('sha512').update(data).digest('base64'), archive.integrity)
  const binary = execFileSync('tar', ['-xzOf', '-', 'package/bin/esbuild'], { input: data, maxBuffer: Infinity })
  assert.equal(createHash('sha256').update(binary).digest('hex'), driver['esbuild.binaryHashes'][pkg + '/bin/esbuild'])
  const target = join(process.argv[2], 'arm64-v8a')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'libandroid_esbuild.so'), binary)
} finally {
  await rm(work, { recursive: true, force: true })
}
