// npm 工作区的包目录和文件别名都指向同一份源文件。测试项目不依赖宿主的 node_modules。
module.exports = {
  sources: {
    'package.json': '{"main":"entry.cjs"}',
    'entry.cjs': `
      const assert = require('node:assert/strict')
      const original = process.sourceMapsEnabled
      try {
        process.setSourceMapsEnabled(true)
        const pkg = require('@sample/value')
        assert.equal(pkg, require('./packages/value/index.js'))
        assert.equal(pkg, require('./alias.js'))
        assert.equal(pkg.answer, 42)
        assert.ok(require.resolve('@sample/value').endsWith('/packages/value/index.js'))
        assert.match(pkg.stack(), /original[.]ts:6:1/)
        const linked = require('@sample/value/esm')
        assert.equal(linked, require('./packages/value/entry.mjs'))
        assert.equal(linked.answer, 42)
        process.setSourceMapsEnabled(false)
        assert.match(pkg.stack(), /index[.]js:/)
        module.exports = 'ok'
      } finally {
        process.setSourceMapsEnabled(original)
      }
    `,
    'packages/value/package.json': JSON.stringify({
      name: '@sample/value', exports: { '.': './index.js', './esm': './entry.mjs' },
    }),
    'packages/value/index.js': 'exports.stack = () => new Error("mapped").stack; exports.answer = require("dep")\n//# sourceMappingURL=index.js.map',
    'packages/value/index.js.map': JSON.stringify({
      version: 3, file: 'index.js', sources: ['original.ts'], names: [], mappings: 'AAKA',
    }),
    'packages/value/entry.mjs': "import { answer as value } from './index.js'; export const answer = value",
    'packages/node_modules/dep/index.js': 'module.exports = 42',
    'node_modules/dep/index.js': 'module.exports = 7',
  },
  links: {
    'node_modules/@sample/value': 'packages/value',
    'alias.js': 'packages/value/index.js',
  },
}
