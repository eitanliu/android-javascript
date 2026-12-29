import { build } from 'esbuild'
import { asyncWrapProviders } from 'node:async_hooks'
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { METHODS, STATUS_CODES } from 'node:http'
import { constants as http2Constants, getDefaultSettings } from 'node:http2'
import { basename, join } from 'node:path'
import { kStringMaxLength } from 'node:buffer'
import { getSystemErrorMap, inspect } from 'node:util'
import { constants as cryptoConstants } from 'node:crypto'
import { constants as zlibConstants } from 'node:zlib'
import { constants as sqliteConstants } from 'node:sqlite'
import constants from 'node:constants'
import dns from 'node:dns'
import { rootCertificates } from 'node:tls'
import punycode from 'node:punycode'

const page = process.argv[3] === 'webview'
// 使用构建机 Node 的协议和兼容标志，平台相关的 errno、文件标志以 Android 为准。
const portable = Object.fromEntries(Object.entries(constants).filter(([name]) =>
  /^(UV_|PRIORITY_|COPYFILE_|TLS1|SSL_OP_|RSA_|ENGINE_)/.test(name)))
const dnsCodes = Object.fromEntries(Object.entries(dns).filter(([key, value]) =>
  /^[A-Z0-9_]+$/.test(key) && ['string', 'number'].includes(typeof value)))
const { OPENSSL_VERSION_NUMBER, ...cryptoFlags } = cryptoConstants
// 只保留发行信息，不把构建机的平台、原生模块 ABI 或组件版本注入设备。
const { name, lts, sourceUrl, headersUrl } = process.release
const target = { version: process.version, node: process.versions.node, release: { name, lts, sourceUrl, headersUrl } }
// 仅打包与架构无关的事件阶段和无扩展名文件格式编号。
const { trace, internal } = process.binding('constants')
const output = join(process.argv[2] ?? '../build/javascript-test', 'javascript', page ? 'webview' : 'runtime')
const notices = []

// 源码里的许可声明可能不在包级 LICENSE 中。交给 esbuild 提取，随现有 NOTICE.txt 一起发布。
async function buildScript(options) {
  const result = await build({ ...options, legalComments: 'external', write: false })
  for (const file of result.outputFiles) {
    if (file.path.endsWith('.LEGAL.txt')) {
      notices.push(basename(options.outfile) + '\n' + file.text.trimEnd())
    } else {
      await writeFile(file.path, file.contents)
    }
  }
  return result.metafile
}

// 命令行测试目录与 Gradle 的变体目录独立。切换分支后不要保留上一种实现的旧资源。
if (process.argv[2] === undefined) await rm(output, { recursive: true, force: true })
await mkdir(output, { recursive: true })
const metafile = await buildScript({
  entryPoints: [page ? 'src/execute.js' : 'src/index.js'],
  globalName: page ? 'scriptBody' : undefined,
  outfile: output + '/bootstrap.js',
  bundle: true,
  // 沙箱没有浏览器内建对象，选择可以独立运行的入口。
  platform: 'neutral',
  plugins: [{
    // 让默认会话与 REPL 子上下文共用同一份纯 JS 实现，各自在自己的全局环境初始化。
    name: 'inspect-realm',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]node-inspect-extracted[\\/]dist[\\/]inspect\.js$/ }, async ({ path }) => ({
        contents: 'export function createInspect() { const module = { exports: {} }, exports = module.exports;\n' +
          await readFile(path, 'utf8') + '\nreturn module.exports }\nexport default createInspect()',
      }))
      builder.onLoad({ filter: /[\\/]node-inspect-extracted[\\/]index\.mjs$/ }, async ({ path }) => ({
        contents: await readFile(path, 'utf8') + '\nexport { createInspect } from "./dist/inspect.js"\n',
      }))
    },
  }, {
    // Node 从原型读取 isTrusted。运行库使用的 shim 将实例固定为 false，会遮蔽中止事件的实际来源。
    name: 'runtime-event-origin',
    setup(builder) {
      if (page) return
      builder.onLoad({ filter: /[\\/]event-target-shim[\\/]index\.mjs$/ }, async ({ path }) => {
        const contents = await readFile(path, 'utf8')
        const pkg = JSON.parse(await readFile(join(path, '../package.json'), 'utf8'))
        const fixed = /Object\.defineProperty\(this, "isTrusted", \{\s*value: false,\s*enumerable: true,\s*\}\);/
        if (pkg.name !== 'event-target-shim' || pkg.version !== '6.0.2' || contents.split(fixed).length !== 2) {
          throw Error('Unexpected Event trust descriptor')
        }
        return { contents: contents.replace(fixed, '') }
      })
    },
  }, {
    // 流库内建的浏览器 nextTick 依赖定时器。导出它实际导入的调度对象，交给会话安装统一的微任务顺序。
    name: 'stream-scheduler',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]@jspm[\\/]core[\\/]nodelibs[\\/]browser[\\/]stream\.js$/ }, async ({ path }) => {
        const contents = await readFile(path, 'utf8')
        const pkg = JSON.parse(await readFile(join(path, '../../../package.json'), 'utf8'))
        // readableBuffer 的原型访问器不可重定义。构建时将实际读队列和公开数组一起接入，避免维护两份缓存。
        const queue = 'new BufferList()'
        const getter = 'return (this || _global$2)._readableState && (this || _global$2)._readableState.buffer;'
        // 依赖的 _final 重入分支将错误类当作普通函数调用，遮蔽了真正的重复回调错误。
        const edits = [
          [queue, 'new ReadableQueue()'],
          [getter, getter.slice(0, -1) + '.chunks;'],
          // 不能让同步批次的预读微任务抢在上次异步迭代交付之前，否则会把相邻批次提前合并。
          ['process$1.nextTick(maybeReadMore_, stream, state);', [
            'if (syncBatchReaders.has(stream)) setImmediate(maybeReadMore_, stream, state);',
            'else process$1.nextTick(maybeReadMore_, stream, state);',
          ].join('\n')],
          ['? err : ERR_MULTIPLE_CALLBACK()', '? err : new ERR_MULTIPLE_CALLBACK()'],
          ['onfinishCallbacks[i]();', 'onfinishCallbacks[i](null);'],
          ['let j = 1; j < streamKeys.length;', 'let j = 0; j < streamKeys.length;'],
          // 订阅前就已关闭的流须立即判定错误。若等到下一轮再检查，迭代器可能已读空最后一块而掩盖提前关闭。
          ['const onclosed = () => {', [
            'if (closed) {',
            '  let notify = callback;',
            '  callback = (...args) => process$1.nextTick(() => notify.apply(stream, args));',
            '  onclose();',
            '  const listen = options.error !== false;',
            '  if (listen) stream.on("error", nop);',
            '  return () => {',
            '    notify = nop;',
            '    if (listen) stream.removeListener("error", nop);',
            '  };',
            '}',
            'const onclosed = () => {',
          ].join('\n')],
          // 同步 EOF 尚无人读取时暂存一次通知。非零 read 消费该通知，迟到的监听器则先于 end 收到 readable。
          ['state.ended = true;\n    if (state.sync) {', [
            'state.ended = true;',
            'if (state.sync && !state.flowing && !state.needReadable && !(stream.listenerCount("readable") > 0)) {',
            '  deferredEOF.add(state);',
            '  return;',
            '}',
            'if (state.sync) {',
          ].join('\n')],
          ['if (n !== 0) state.state &= ~kEmittedReadable;', [
            'if (n !== 0) {',
            '  deferredEOF.delete(state);',
            '  state.state &= ~kEmittedReadable;',
            '}',
          ].join('\n')],
          ['} else if (!state.reading) {\n          process$1.nextTick(nReadingNextTick, this || _global$2);', [
            '} else {',
            '  if (deferredEOF.delete(state)) emitReadable(this || _global$2);',
            '  if (!state.reading) process$1.nextTick(nReadingNextTick, this || _global$2);',
          ].join('\n')],
        ]
        if (pkg.name !== '@jspm/core' || pkg.version !== '2.1.0' ||
            edits.some(([before]) => contents.split(before).length !== 2)) {
          throw Error('Unexpected stream implementation')
        }
        const module = JSON.stringify(join(process.cwd(), 'src/readable-queue.js'))
        return {
          contents: 'import { ReadableQueue, syncBatchReaders } from ' + module + '\n' +
            'const deferredEOF = new WeakSet()\n' +
            edits.reduce((text, [before, after]) => text.replace(before, () => after), contents) +
            '\nexport { process as streamScheduler }\n',
        }
      })
    },
  }, {
    // fzstd 初始化的零填充窗口并非已解码数据。没有字典时不得把窗口前缀当成真实输入。
    name: 'zstd-window-history',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]fzstd[\\/]esm[\\/]index\.mjs$/ }, async ({ path }) => {
        const pkg = JSON.parse(await readFile(join(path, '../../package.json'), 'utf8'))
        const contents = await readFile(path, 'utf8')
        const block = 'var blk = rzb(chunk, this.s);'
        const offset = 'var stin = oubt - off;'
        const copied = 'this.s.w.set(blk, this.s.w.length - blk.length);'
        if (pkg.name !== 'fzstd' || pkg.version !== '0.1.1' ||
            [block, offset, copied].some(anchor => contents.split(anchor).length !== 2)) {
          throw Error('Unexpected fzstd implementation')
        }
        return {
          contents: contents
            .replace(block, [
              'if (this.s.d) throw Object.assign(new Error("Dictionary mismatch"), { code: "ZSTD_error_dictionary_wrong", errno: 32 });',
              'this.s.historyBytes ??= 0;',
              block,
            ].join('\n'))
            .replace(offset, offset + '\nif (-stin > st.historyBytes) throw Object.assign(new Error("Data corruption detected"), ' +
              '{ code: "ZSTD_error_corruption_detected", errno: 20 });')
            .replace(copied, copied + '\nthis.s.historyBytes = Math.min(this.s.w.length, this.s.historyBytes + blk.length);'),
        }
      })
    },
  }, {
    // 取消时转换控制器会先清空算法，已解除背压的在途写入仍可能抵达。与 Node 的转换步骤一致，
    // 直接完成这次写入，交由原有取消流程决定 writable 的最终错误。
    name: 'web-stream-state',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]web-streams-polyfill[\\/]dist[\\/]ponyfill\.mjs$/ }, async ({ path }) => {
        const contents = await readFile(path, 'utf8')
        const pkg = JSON.parse(await readFile(join(path, '../../package.json'), 'utf8'))
        const start = 'let n=e._transformRejectCallback;'
        const invalid = reason =>
          'Object.assign(TypeError(' + JSON.stringify('Invalid state: ' + reason) + '), { code: "ERR_INVALID_STATE" })'
        const edits = [
          [start, 'if (e._transformAlgorithm === undefined) return completedTransform;' + start],
          // 直接沿用流库的接收者判断及同步抛错或 Promise 拒绝时机。普通可读控制器和队列策略在 Node 上没有错误码。
          ...[
            'ReadableStream', 'ReadableStreamDefaultReader', 'ReadableStreamBYOBReader',
            'WritableStream', 'WritableStreamDefaultWriter', 'TransformStream',
          ].map(name => [
            'TypeError(`' + name + '.prototype.${e} can only be used on a ' + name + '`)',
            'Object.assign(TypeError(\'Value of "this" must be of type ' + name + '\'), { code: "ERR_INVALID_THIS" })',
          ]),
          // 写端中止遇到并发转换失败时，取消算法可能已清空。同步抛错也必须进入完成 Promise，
          // 否则 abort() 与 writer.closed 都不会结算。成功路径不额外排入微任务。
          ['let i=n._cancelAlgorithm(t);', 'let i;try{i=n._cancelAlgorithm(t)}catch(error){i=rejectTransform(error)}', 2],
          ['TypeError(`Readable side is not in a state that permits enqueue`)', invalid('Unable to enqueue')],
          ['TypeError(`TransformStream terminated`)', invalid('TransformStream has been terminated')],
          ['TypeError(`The stream is closing or closed and cannot be written to`)', invalid('WritableStream is closed')],
          ['TypeError(`The stream (in ${t} state) is not in the writable state and cannot be closed`)', invalid('WritableStream is closed')],
          ['H(this)?f(TypeError(`Cannot close an already-closing stream`))', 'H(this)?f(' + invalid('Failure closing WritableStream') + ')'],
          ['H(e)?f(TypeError(`Cannot close an already-closing stream`))', 'H(e)?f(' + invalid('Failure to close WritableStream') + ')'],
          // 只有默认读取器命中已缓存数据时，Node 的快速路径先写 done。等待中的读取、EOF 和 BYOB 保持原顺序。
          ['this._promise=l({value:e,done:!1})}_closeSteps(){', 'this._promise=l({done:!1,value:e})}_closeSteps(){'],
        ]
        if (pkg.name !== 'web-streams-polyfill' || pkg.version !== '4.5.1' ||
            edits.some(([before, , count = 1]) => contents.split(before).length !== count + 1)) {
          throw Error('Unexpected Web Streams implementation')
        }
        return {
          contents: 'const completedTransform = Promise.resolve(), rejectTransform = Promise.reject.bind(Promise)\n' +
            edits.reduce((text, [before, after]) => text.replaceAll(before, () => after), contents),
        }
      })
    },
  }],
  mainFields: ['module', 'main'],
  format: 'iife',
  // Forge 仅在 Node 环境加载该分支，沙箱的 require 只解析本地内置模块。
  external: ['crypto'],
  alias: {
    buffer: '@jspm/core/nodelibs/buffer',
    'node:buffer': '@jspm/core/nodelibs/buffer',
    'node:events': '@jspm/core/nodelibs/events',
    'node:path': 'path-browserify',
    'node:stream': '@jspm/core/nodelibs/stream',
    'node:url': 'whatwg-url',
  },
  target: 'es2020',
  // AndroidX 系统沙箱最低为 WebView 104。保留 V8 私有字段的接收者校验，旧版页面入口仍按 ES2020 转换。
  supported: page ? {} : { 'class-private-field': true },
  define: {
    global: 'globalThis',
    'import.meta.url': '""',
    NODE_HTTP_STATUS_CODES: JSON.stringify(STATUS_CODES),
    NODE_HTTP_METHODS: JSON.stringify(METHODS),
    NODE_HTTP2_CONSTANTS: JSON.stringify(Object.entries(Object.getOwnPropertyDescriptors(http2Constants))
      .map(([key, descriptor]) => [key, descriptor.value, descriptor.enumerable])),
    NODE_HTTP2_DEFAULTS: JSON.stringify(getDefaultSettings()),
    NODE_ASYNC_PROVIDERS: JSON.stringify(asyncWrapProviders),
    NODE_DOM_EXCEPTION_CODES: JSON.stringify({ ...DOMException }),
    NODE_TARGET_RELEASE: JSON.stringify(target),
    NODE_PUNYCODE_VERSION: JSON.stringify(punycode.version),
    NODE_MAX_STRING_LENGTH: String(kStringMaxLength),
    NODE_BUFFER_POOL_SIZE: String(Buffer.poolSize),
    NODE_STYLES: JSON.stringify(inspect.colors),
    NODE_SYSTEM_ERRORS: JSON.stringify([...getSystemErrorMap()]),
    NODE_PORTABLE_CONSTANTS: JSON.stringify(portable),
    NODE_BINDING_CONSTANTS: JSON.stringify({ trace, internal }),
    NODE_CRYPTO_CONSTANTS: JSON.stringify(cryptoFlags),
    NODE_ZLIB_CONSTANTS: JSON.stringify(zlibConstants),
    NODE_SQLITE_CONSTANTS: JSON.stringify(sqliteConstants),
    NODE_DNS_CODES: JSON.stringify(dnsCodes),
    NODE_TLS_ROOTS: JSON.stringify(rootCertificates),
    // JavaScriptIsolate 没有 navigator，依赖内部的默认 locale 不从设备读取。
    'navigator.language': '"en-US"',
    'navigator.appName': '"Netscape"',
  },
  minify: true,
  metafile: true,
})

// 只收集实际进入运行库的依赖，不把开发工具打包到 AAR。
const packages = new Set()
for (const input of Object.keys(metafile.inputs)) {
  if (input.startsWith('node_modules/')) {
    const { dir } = /^(?<dir>.*node_modules\/(?:@[^/]+\/)?[^/]+)/.exec(input).groups
    packages.add(dir)
  }
}
for (const dir of [...packages].sort()) {
  const { name, version, license: identifier } = JSON.parse(await readFile(dir + '/package.json', 'utf8'))
  const license = (await readdir(dir)).find(file => /^licen[sc]e\b/i.test(file))
  if (name === '@bokuweb/zstd-wasm') {
    notices.push(name + '@' + version + '\n' + await readFile('licenses/zstd-wasm.txt', 'utf8'))
    notices.push(await readFile('licenses/zstd.txt', 'utf8'))
    continue
  }
  // 此包在 README 声明版权和许可，发布包遗漏了许可正文。随同作者的文件库附上完整正文。
  if (!license && name === 'glob-to-regex.js' && identifier === 'Apache-2.0') {
    notices.push(name + '@' + version + ' © streamich\n' + await readFile('node_modules/memfs/LICENSE', 'utf8'))
    continue
  }
  if (!license) throw new Error('Missing license for ' + name)
  notices.push(name + '@' + version + '\n' + await readFile(dir + '/' + license, 'utf8'))
}
if (!page) {
  // 使用与目标 Node 相同的 Amaro 发布包。把内嵌 SWC 字节移到独立资源，不进入引导脚本。
  const amaro = 'node_modules/amaro'
  const metadata = JSON.parse(await readFile(amaro + '/package.json', 'utf8'))
  if (metadata.version !== process.versions.amaro) {
    throw Error('Expected amaro@' + process.versions.amaro + ' for ' + process.version)
  }
  const sourceText = await readFile(amaro + '/dist/index.js', 'utf8')
  const embedded = /var bytes = Buffer2\.from\("([A-Za-z0-9+/=]+)", "base64"\);/.exec(sourceText)
  if (!embedded) throw Error('Cannot locate embedded SWC module in amaro@' + metadata.version)
  const wasm = Buffer.from(embedded[1], 'base64')
  if (!WebAssembly.validate(wasm)) throw Error('Invalid SWC module in amaro@' + metadata.version)
  const adapter = sourceText.slice(0, embedded.index) + 'var bytes = amaroBytes;' +
    sourceText.slice(embedded.index + embedded[0].length)
  await writeFile(output + '/amaro.js', '// Modified: load SWC bytes from amaro.wasm.\n' + adapter)
  await writeFile(output + '/amaro.wasm', wasm)
  notices.push('amaro@' + metadata.version + ' https://github.com/nodejs/amaro\n' +
    'Modified dist/index.js to load SWC from a separate asset.\n' + await readFile(amaro + '/LICENSE.md', 'utf8'))
  notices.push('SWC (distributed with amaro@' + metadata.version + ')\n' + await readFile(amaro + '/dist/LICENSE', 'utf8'))

  // 引导代码与二进制分开，未打开数据库的会话不需要读取或运行 SQLite。
  const pkg = 'node_modules/@sqlite.org/sqlite-wasm'
  const { name, version } = JSON.parse(await readFile(pkg + '/package.json', 'utf8'))
  await buildScript({
    entryPoints: [pkg + '/dist/index.mjs'],
    outfile: output + '/sqlite3.js',
    bundle: true,
    globalName: 'sqliteDriver',
    format: 'iife',
    platform: 'neutral',
    target: 'es2022',
    define: { 'import.meta.url': '"file:///sqlite3.js"' },
    minify: true,
  })
  await copyFile(pkg + '/dist/sqlite3.wasm', output + '/sqlite3.wasm')
  notices.push(name + '@' + version + '\n' + await readFile(pkg + '/LICENSE.md', 'utf8'))
  const source = 'https://github.com/nodejs/node/blob/' + process.version + '/src/node_root_certs.h'
  notices.push('Node.js ' + process.version + ' bundled Mozilla CA certificates\n' + source + '\n' +
    await readFile('licenses/node.txt', 'utf8'))
}
await writeFile(output + '/NOTICE.txt', notices.join('\n\n'))
if (!page) {
  await copyFile('node_modules/brotli-wasm-custom-dictionary/pkg.web/brotli_wasm_bg.wasm', output + '/brotli.wasm')
  await copyFile('node_modules/@bokuweb/zstd-wasm/dist/esm/zstd.wasm', output + '/zstd.wasm')
}
