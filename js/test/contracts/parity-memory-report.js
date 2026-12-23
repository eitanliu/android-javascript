const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const dir = fs.mkdtempDisposableSync(path.join(require('os').tmpdir(), 'report-'))
const { report } = process
const { directory, compact, excludeEnv, excludeNetwork } = report
try {
  Object.assign(report, { directory: dir.path, compact: true, excludeEnv: true, excludeNetwork: true })
  assert.equal(report.writeReport('sample.json', new Error('sample')), 'sample.json')
  const value = JSON.parse(fs.readFileSync(path.join(dir.path, 'sample.json'), 'utf8'))
  assert.equal(value.header.trigger, 'API')
  assert.equal(value.header.filename, 'sample.json')
  assert.equal(value.javascriptStack.message, 'Error: sample')
  assert.equal('environmentVariables' in value, false)
} finally {
  Object.assign(report, { directory, compact, excludeEnv, excludeNetwork })
  dir.remove()
}
'ok'
