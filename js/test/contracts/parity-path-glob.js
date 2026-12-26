const assert = require('node:assert/strict')
const path = require('node:path')
const posix = require('node:path/posix')
const win32 = require('node:path/win32')

// 目录层级、末尾分隔符与开头的 ./ 分别参与匹配。模式里的反斜杠始终按分隔符处理。
for (const api of [path, path.posix, posix, path.win32, win32]) {
  for (const [value, pattern, expected] of [
    ['', '', true],
    ['', '*', false],
    ['', '**', true],
    ['src//sub/./index.js', 'src/sub/index.js', true],
    ['src/sub/index.js', 'src//sub/./index.js', true],
    ['src/trash/../index.js', 'src/*.js', true],
    ['src/index.js', 'src/sub/../*.js', true],
    ['src/sub/index.js', 'src\\**\\*.js', true],
    ['src/index.js', './src/*.js', false],
    ['./src/index.js', './src/*.js', true],
    ['./src/index.js', '**/*.js', false],
    ['src/', 'src', true],
    ['src', 'src/', false],
    ['src', 'src/**', false],
    ['src/', 'src/**', true],
    ['src/sub/', 'src/**/', true],
    ['src/sub', 'src/**/', false],
    ['src/index.js', 'src/**/index.js', true],
    ['src/.cache/index.js', 'src/**/index.js', false],
    ['src/.cache/index.js', 'src/.*/index.js', true],
    ['src/.hidden.js', '**/{.rc,*.js}', false],
    ['src/.rc', '**/{.rc,*.js}', true],
    ['src/sub/index.ts', '{src/sub,lib}/index.{js,ts}', true],
    ['src/a/b/a/c', '**/a/c', true],
    ['src/abc.js', 'src/@(abc|def).js', true],
    ['src/abc.js', 'src/!(abc).js', false],
    ['src/z.js', 'src/[!a-c].js', true],
    ['src/[ab].js', 'src/[ab].js', false],
    ['.', '*', false],
    ['..', '.*', false],
    ['src/.', 'src/**', false],
    ['FOO', 'foo', false],
  ]) {
    assert.equal(api.matchesGlob(value, pattern), expected, JSON.stringify({ value, pattern }))
  }
  assert.throws(() => api.matchesGlob({}, '*'), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.throws(() => api.matchesGlob('src', null), { code: 'ERR_INVALID_ARG_TYPE' })
}
assert.equal(win32.matchesGlob('c:\\src\\a.js', 'C:/src/*.js'), true)
assert.equal(win32.matchesGlob('src\\main.JS', 'src/*.js'), true)
assert.equal(win32.matchesGlob('src\\main.JS', 'src/main.js'), false)
assert.equal(posix.matchesGlob('c:\\src\\a.js', 'C:/src/*.js'), false)
assert.equal(win32.matchesGlob('\\\\server\\share\\a.js', '//server/share/*.js'), true)
assert.equal(win32.matchesGlob('\\\\server\\share\\a.js', '/server/share/*.js'), false)
'ok'
