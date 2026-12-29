import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { join } from 'node:path'
import { parse } from 'acorn'
import { analyze } from 'eslint-scope'
import officialHarness from './common.cjs'
import { eventSourceFlag, streamIteratorFlag, vmModulesFlag } from './protocol.mjs'

// 只调度已审阅的公开接口测试。发现新文件时先收录，不能仅凭文件名或静态导入执行未知程序。
const portable = new Set(`
  assert-async assert-calltracker-getCalls assert-calltracker-report assert-calltracker-verify
  assert-class assert-class-destructuring assert-deep-with-error assert-fail assert-if-error assert-typedarray-deepequal
  assert-fail-deprecation
  async-hooks-asyncresource-constructor async-hooks-constructor async-hooks-enable-disable
  async-hooks-run-in-async-scope-this-arg asyncresource-bind
  async-local-storage-enter-with async-local-storage-run-scope async-wrap-constructor async-wrap-trigger-id
  btoa-atob console-async-write-error console-clear console-count console-instance console-log-stdio-broken-dest
  console-log-throw-primitive console-methods console-not-call-toString console-stdio-setters console-sync-write-error
  console-tty-colors console-tty-colors-per-stream
  console-assign-undefined console-diagnostics-channels console-group
  next-tick-domain next-tick-fixed-queue-regression next-tick-ordering2
  buffer-constructor-deprecation-error buffer-isutf8 buffer-of-no-deprecation buffer-slow
  buffer-arraybuffer buffer-ascii buffer-badhex buffer-bigint64 buffer-compare-offset buffer-compare
  buffer-copy buffer-equals buffer-failed-alloc-typed-arrays buffer-fakes buffer-generic-methods
  buffer-includes buffer-inheritance buffer-inspect buffer-isascii buffer-isencoding buffer-iterator
  buffer-new buffer-no-negative-allocation buffer-parent-property buffer-prototype-inspect
  buffer-read buffer-readdouble buffer-readfloat buffer-readint buffer-readuint buffer-resizable
  buffer-safe-unsafe buffer-set-inspect-max-bytes buffer-sharedarraybuffer buffer-slice buffer-swap
  buffer-tojson buffer-tostring-range buffer-tostring buffer-write buffer-writedouble buffer-writefloat
  buffer-writeint buffer-writeuint buffer-zero-fill-reset buffer-zero-fill
  buffer-indexof buffer-over-max-length buffer-stringlength string-decoder
  icu-transcode
  async-local-storage-bind async-local-storage-exit-does-not-leak async-local-storage-isolation async-local-storage-snapshot
  diagnostics-channel-bind-store diagnostics-channel-safe-subscriber-errors
  diagnostics-channel-tracing-channel-promise-early-exit diagnostics-channel-tracing-channel-promise-error
  diagnostics-channel-tracing-channel-promise diagnostics-channel-tracing-channel-promise-run-stores
  diagnostics-channel-has-subscribers diagnostics-channel-object-channel-pub-sub diagnostics-channel-pub-sub
  diagnostics-channel-symbol-named diagnostics-channel-sync-unsubscribe diagnostics-channel-tracing-channel-args-types
  diagnostics-channel-tracing-channel-callback-default-context diagnostics-channel-tracing-channel-callback-early-exit
  diagnostics-channel-tracing-channel-callback-error diagnostics-channel-tracing-channel-callback-run-stores
  diagnostics-channel-tracing-channel-callback diagnostics-channel-tracing-channel-has-subscribers
  diagnostics-channel-tracing-channel-sync-early-exit diagnostics-channel-tracing-channel-sync-error
  diagnostics-channel-tracing-channel-sync-run-stores diagnostics-channel-tracing-channel-sync
  event-emitter-add-listeners event-emitter-check-listener-leaks event-emitter-emit-context
  event-emitter-error-monitor event-emitter-errors event-emitter-get-max-listeners event-emitter-invalid-listener
  event-emitter-listener-count event-emitter-listeners-side-effects event-emitter-listeners
  event-emitter-max-listeners-warning-for-null event-emitter-max-listeners-warning-for-symbol
  event-emitter-max-listeners-warning event-emitter-max-listeners event-emitter-method-names
  event-emitter-modify-in-emit event-emitter-no-error-provided-to-error-event event-emitter-num-args
  event-emitter-once event-emitter-prepend event-emitter-remove-all-listeners event-emitter-remove-listeners
  event-emitter-set-max-listeners-side-effects event-emitter-special-event-names event-emitter-subclass
  event-emitter-symbols events-getmaxlisteners events-list events-listener-count-with-listener events-once
  path path-basename path-dirname path-extname path-glob path-isabsolute path-join path-makelong
  path-normalize path-parse-format path-posix-exists path-posix-relative-on-windows path-relative
  path-win32-exists path-zero-length-strings querystring-escape querystring-maxKeys-non-finite
  querystring-multichar-separator string-decoder-end string-decoder-fuzz
  url-domain-ascii-unicode url-fileurltopath url-format-invalid-input url-format-whatwg
  url-format url-invalid-file-url-path-input url-parse-format url-parse-query url-pathtofileurl url-relative
  url-revokeobjecturl url-urltooptions urlpattern-invalidthis urlpattern-types urlpattern
  util-deprecate-invalid-code util-format util-inherits util-inspect-getters-accessing-this
  util-isDeepStrictEqual util-isPartialDeepStrictEqual util-stripvtcontrolcharacters util-text-decoder util-types-exists
  mime-whatwg
  whatwg-encoding-custom-api-basics whatwg-encoding-custom-textdecoder-api-invalid-label
  whatwg-encoding-custom-textdecoder-ignorebom whatwg-encoding-custom-textdecoder-invalid-arg
  whatwg-encoding-custom-textdecoder-streaming whatwg-events-add-event-listener-options-passive
  whatwg-events-add-event-listener-options-signal whatwg-events-customevent whatwg-headers
  whatwg-url-custom-deepequal whatwg-url-custom-global whatwg-url-custom-href-side-effect
  whatwg-url-custom-searchparams-append whatwg-url-custom-searchparams-constructor
  whatwg-url-custom-searchparams-delete whatwg-url-custom-searchparams-entries whatwg-url-custom-searchparams-foreach
  whatwg-url-custom-searchparams-get whatwg-url-custom-searchparams-getall whatwg-url-custom-searchparams-has
  whatwg-url-custom-searchparams-inspect whatwg-url-custom-searchparams-keys whatwg-url-custom-searchparams-set
  whatwg-url-custom-searchparams-stringifier whatwg-url-custom-searchparams-values whatwg-url-custom-tostringtag
  whatwg-url-invalidthis whatwg-url-override-hostname whatwg-url-parse-fast-path whatwg-url-properties
  whatwg-url-searchparams-fast-path whatwg-webstreams-transform-stream-members
  whatwg-encoding-custom-fatal-streaming whatwg-encoding-custom-textdecoder-fatal
  whatwg-encoding-custom-textdecoder-utf16-surrogates whatwg-writablestream-close
  whatwg-readablestream-tee-cancel-settle whatwg-transformstream-parked-write-error
  domexception-cause event-target eventtarget-custom-inspect-does-not-throw eventtarget-once-twice
  compile-cache-api-error diagnostics-channel-many-channels
  domain-add-remove domain-ee-error-listener domain-ee-implicit domain-intercept domain-run
  domain-bind-timeout domain-nexttick domain-timer domain-multiple-errors domain-timers
  domain-timers-uncaught-exception
  global-domexception global-encoder global-webstreams webstream-string-tag os-constants-signals os-eol tojson-perf_hooks
  pipe-return-val readable-from readable-from-web-enqueue-then-close readable-single-end
  webstreams-abort-controller webstreams-compression-buffer-source webstreams-finished
  webstreams-pipeto-writer-released-race webstreams-writer-closed-abort-pending
  zlib-brotli-from-string zlib-brotli-reset zlib-close-after-write zlib-const zlib-create-raw
  zlib-empty-buffer zlib-from-string zlib-negative-zero zlib-unzip-one-byte-chunks zlib-write-after-flush
  zlib-zero-byte zlib-zstd-from-string zlib-close-after-error zlib-write-after-close
  stream-await-drain-writers-in-synchronously-recursion-write stream-big-push stream-catch-rejections stream-decoder-objectmode
  stream-backpressure stream-big-packet stream-construct stream-end-paused
  stream-pipe-await-drain-push-while-write stream-pipe-await-drain stream-pipe-deadlock
  stream-readable-destroy stream-readable-event stream-readable-to-web-byob stream-readable-to-web-termination
  stream-transform-split-objectmode stream-writable-final-async
  stream-drop-take stream-forEach stream-filter stream-map
  stream-readable-object-multi-push-async stream-unshift-read-race stream-push-order stream-push-strings
  stream-destroy-event-order stream-duplexpair stream-end-of-streams stream-error-once
  stream-pipe-await-drain-manual-resume stream-pipe-flow stream-pipe-multiple-pipes
  stream-readable-data stream-readable-dispose stream-readable-emittedReadable stream-readable-needReadable
  stream-readable-next-no-null stream-readable-to-web-termination-byob stream-reduce stream-toArray
  stream-transform-destroy stream-writable-destroy stream-writable-end-multiple stream-writable-write-cb-twice
  stream2-base64-single-char-read-end stream2-basic stream2-decode-partial stream2-objects
  stream2-compatibility stream2-push stream2-readable-empty-buffer-no-eof stream2-readable-non-empty-end
  stream2-unpipe-drain stream3-pause-then-read
  stream2-pipe-error-handling stream2-read-correct-num-bytes-in-utf8 stream2-readable-legacy-drain
  stream2-readable-wrap stream2-readable-wrap-destroy stream2-readable-wrap-empty stream2-readable-wrap-error
  stream2-set-encoding stream2-transform stream3-cork-end stream3-cork-uncork stream3-pipeline-async-iterator
  stream-duplex-props stream-ispaused stream-objectmode-undefined stream-readable-constructor-set-methods
  stream-readable-default-encoding stream-readable-invalid-chunk stream-readable-setEncoding-null
  stream-transform-constructor-set-methods stream-transform-split-highwatermark
  stream-writable-aborted stream-writable-change-default-encoding stream-writable-constructor-set-methods
  stream-writable-decoded-encoding stream-writable-invalid-chunk stream-writable-null stream-writable-properties
  stream-auto-destroy stream-duplex-destroy stream-duplex-end stream-duplex-readable-end stream-duplex-readable-writable
  stream-duplex-writable-finished stream-events-prepend stream-inheritance stream-once-readable-pipe
  stream-passthrough-drain stream-pipe-after-end stream-pipe-cleanup-pause stream-pipe-cleanup stream-pipe-error-handling
  stream-pipe-event stream-pipe-flow-after-unpipe stream-pipe-manual-resume stream-pipe-objectmode-to-non-objectmode
  stream-pipe-same-destination-twice stream-pipe-unpipe-streams stream-pipe-without-listenerCount
  stream-pipeline-async-iterator stream-pipeline-duplex stream-pipeline-queued-end-in-destroy stream-pipeline-with-empty-string
  stream-readable-aborted stream-readable-add-chunk-during-data stream-readable-async-iter-half-open-duplex
  stream-readable-didRead stream-readable-end-destroyed stream-readable-ended stream-readable-error-end
  stream-readable-hwm-0 stream-readable-hwm-0-async stream-readable-hwm-0-no-flow-data
  stream-readable-no-unneeded-readable stream-readable-pause-and-resume stream-readable-readable-then-resume
  stream-readable-readable stream-readable-reading-readingMore stream-readable-resumeScheduled stream-readable-resume-hwm
  stream-readable-setEncoding-existing-buffers stream-readable-strategy-option stream-readable-unshift
  stream-readable-with-unimplemented-_read stream-readableListening-state stream-set-default-hwm
  stream-transform-callback-twice stream-transform-final-sync stream-transform-final stream-transform-flush-data
  stream-transform-hwm0 stream-transform-objectmode-falsey-value stream-typedarray stream-uint8array
  stream-unpipe-event stream-unshift-empty-chunk stream-writable-clear-buffer stream-writable-ended-state
  stream-writable-final-destroy stream-writable-final-throw stream-writable-finish-destroyed stream-writable-finished-state
  stream-writable-finished stream-writable-needdrain-state stream-writable-writable stream-writable-write-error
  stream-writable-write-writev-finish stream-writableState-ending stream-writableState-uncorked-bufferedRequestCount
  stream-write-destroy stream-write-drain stream-write-final stream-writev
  module-builtin module-isBuiltin module-setsourcemapssupport
  module-nodemodulepaths module-relative-lookup util-exception-with-host-port
  process-constrained-memory process-default process-getactiveresources-track-multiple-timers
  process-getactiveresources-track-interval-lifetime process-getactiveresources-track-timer-lifetime
  process-prototype process-ref-unref process-setsourcemapsenabled process-no-deprecation
  stream-aliases-legacy stream-pipe-needDrain stream-writable-write-cb-error
  webstream-encoding-inspect webstream-readable-from
  webstreams-adapters-writable-buffer-sources webstreams-compression-bad-chunks
  whatwg-webstreams-compression whatwg-webstreams-encoding whatwg-readablebytestream-bad-buffers-and-views
  stream-compose stream-readable-emit-readable-short-stream streams-highwatermark
  webstreams-compose webstreams-queue-wraparound whatwg-readablestream-byob-read-min
  perf-hooks-histogram-diff perf-hooks-histogram-import perf-hooks-resourcetiming-attributes perf-hooks-resourcetiming
  perf-hooks-timerify-basic perf-hooks-timerify-constructor perf-hooks-timerify-error perf-hooks-timerify-invalid-args
  perf-hooks-timerify-multiple-wrapping perf-hooks-timerify-return-value perf-hooks-usertiming
  performance-global performance-measure-detail performance-resourcetimingbufferfull performance-resourcetimingbuffersize
  performance-function-async
  timers-api-refs timers-args timers-clear-null-does-not-throw-error timers-clear-object-does-not-throw-error
  timers-clear-timeout-interval-equivalent timers-clearImmediate-als timers-clearImmediate timers-immediate
  timers-invalid-clear timers-promises-scheduler timers-promises timers-refresh-in-callback timers-this
  timers-throw-when-cb-not-function timers-to-primitive timers-user-call timers-zero-timeout
  timers-not-emit-duration-zero timers-timeout-with-non-integer
  timers-non-integer-delay timers-same-timeout-wrong-list-deleted timers-unrefd-interval-still-fires
  timers-destroyed timers-dispose timers-timeout-to-interval timers-max-duration-warning
  timers-nan-duration-warning-promises timers-negative-duration-warning-emit-once-per-process
  timers-nan-duration-emit-once-per-process
  timers-unenroll-unref-interval
  punycode sea-assets-not-in-sea sea-get-asset-keys
  readline readline-async-iterators-backpressure readline-carriage-return-between-chunks
  readline-emit-keypress-events readline-interface-escapecodetimeout readline-keys readline-line-separators
  readline-reopen readline-set-raw-mode readline-undefined-columns
  readline-interface-no-trailing-newline readline-interface-recursive-writes
  whatwg-url-custom-parsing whatwg-url-custom-searchparams whatwg-url-custom-searchparams-sort whatwg-url-custom-setters
  whatwg-url-custom-inspect
`.trim().split(/\s+/).map(name => 'test/parallel/test-' + name + '.js'))

// 仅监听原测试自身的独立副本。原生使用用例临时目录，系统引擎使用会话内存卷。
const watchFiles = new Map([
  ['test/parallel/test-fs-watch-ref-unref.js', 'e44ff9c3f1cae6416f4d9705f08a4350eec9476e4e36a7d180253b9feef5c99d'],
  ['test/parallel/test-fs-watchfile-ref-unref.js', 'd2d0d655e25f310ce82d5d547926972ad80906291ae30bb1f36678d32a179be8'],
  ['test/parallel/test-fs-watch-stop-async.js', 'bc55b39c0e775303c8ab1baf5bbf3cbfbbdb81f3469db171b8abc17a4afc834a'],
  ['test/parallel/test-fs-watch-stop-sync.js', '0b07fbab79b8f1501282cf3c45b1150fa683e5b5d350630ba895843a5ff8b278'],
])

// 只读自有文件或在本例新建的目录中读写。两端都使用独占工作目录。
const handleIteration = new Map([
  ['test/parallel/test-fs-promises-file-handle-pull.js', 'c6c7b136032f75e52f578475ffb66917e726604eaf08e475a5bf24aff4abe0f4'],
  ['test/parallel/test-fs-promises-file-handle-pullsync.js', 'b31eceb61899e5974089e493894724bdca1d23aade5b12995893712c39308431'],
  ['test/parallel/test-fs-promises-file-handle-writer.js', 'cfc2f1e0dc983b49a24a87f246234ec721ab63563c25b37a1996ca9ff15febbf'],
])
const localReadFiles = new Map([
  ...handleIteration,
  ['test/parallel/test-readline-input-onerror.js', 'd2b1f54abbd292544a0d0f48a1bc023f82a3a7f441674690af5ea6641d9cbb9e'],
  ['test/parallel/test-readline-async-iterators-destroy.js', '71d8969912c30119c35edf2aa37d4d96cf3997f9aa56f9cb3bd3b0255a5996e0'],
  ['test/parallel/test-fs-promises-readfile-with-fd.js', '0f0e019a9c6bfb37f0dd30e004a59431e6187bc8faa20f2228c02296541947cc'],
  ['test/parallel/test-fs-promises-readfile-empty.js', '20d85098184803bfb9392cb7db509c75e5fe6567c7b5461b487d136a79a809e0'],
  ['test/parallel/test-fs-readfile-empty.js', '396ddfbcdc0057270d2aad2bc06e5ea20ad32caf9c5d89a8592a0ba1fe5bf427'],
])

// 只对这份锁定的拒绝测试接受其四个 data: 字面量，不给其它动态导入或协议增加例外。
const invalidDataUrls = 'test/es-module/test-esm-invalid-data-urls.js'

// 只为锁定原文启用流迭代开关。需要启动其它 Node 进程或手动 GC 的文件不在其中。
const streamIterFiles = new Map([
  ...handleIteration,
  ['test/parallel/test-stream-iter-broadcast-backpressure.js', '8225bcc31e2535477b829e415463aaaacd63526d72cbfc11dbc6f28215c11220'],
  ['test/parallel/test-stream-iter-broadcast-basic.js', 'ae735d3c3ae0615fe2efee54e1a2ceecd6d1e7aba23f8dd1efaa352c432d7448'],
  ['test/parallel/test-stream-iter-broadcast-coverage.js', 'b38a45f2443b5892378074e0e9d9e4eaaf8ae8b168a2aa4ed6a8f1f8f731a184'],
  ['test/parallel/test-stream-iter-broadcast-from.js', '171bf5cd206506bffebc032aa0f16f2767c256b645a6c44ced0167dff39210d9'],
  ['test/parallel/test-stream-iter-consumers-bytes.js', 'f832cc6344143d08f2d19b99860211dbe962d062f6fc42b69443dc7fef083b5d'],
  ['test/parallel/test-stream-iter-consumers-merge.js', '3af244f12fa148db0abf955078d50614f6beced7abd1eb8249a4c49fb55026bc'],
  ['test/parallel/test-stream-iter-consumers-tap.js', '64057eeded69b3ecb3913465b483710e4d03083ecca2ec0a42e01fc661262c01'],
  ['test/parallel/test-stream-iter-consumers-text.js', '7872135d7d8f712a271353ae51f1f1d904ca9c409f6fe7aaebdfe5777a592773'],
  ['test/parallel/test-stream-iter-cross-realm.js', '39d8573e0f5c7e0f96197c7808fc1b6d608a316089622508e0361990d7c36136'],
  ['test/parallel/test-stream-iter-duplex.js', '513ffbb922731623d4849ea1d83272a7597563d621a624e1eeec55c9251e49b1'],
  ['test/parallel/test-stream-iter-factory-signal.js', 'af1bbc2d5247dec7ae78c764d011ee1814cb2a38190097769510ee084824e2d0'],
  ['test/parallel/test-stream-iter-from-async.js', 'b547de8e9beed2c8a3f00dcfd8bb703783519d48210abaf715255ac6a56f2a1c'],
  ['test/parallel/test-stream-iter-from-coverage.js', 'a7c0d5d4d321b52b7896b823711c388d4c02c1297ad2514f679ce482b6ea1d92'],
  ['test/parallel/test-stream-iter-from-sync.js', '834d46de07a97588b7ca96c57491c5eb50a095042147c785a5a5f247c2e54c8e'],
  ['test/parallel/test-stream-iter-from-writable-cache-options.js', '63e11c3c8d69bef922b11ee5fcb4dd7c74d85305b4fba7b2b8026f121c53f4a7'],
  ['test/parallel/test-stream-iter-namespace.js', '2a3d33484ce2ba41257b79e9f1ec06f7f7c18890bc8406daa0a878c7bd53bafb'],
  ['test/parallel/test-stream-iter-pipeto-edge.js', '2a6a2a344c9ea54cda12f2bc872fce2bc7a3b5e96f0fa1d6f78c2e679d49a885'],
  ['test/parallel/test-stream-iter-pipeto-signal.js', '5567684cd7193c2ea620c604158979cdcb88f44c05e23cafeb2caf700db5b600'],
  ['test/parallel/test-stream-iter-pipeto-writev.js', 'd21ea436daad81f6c451be2b93a97036539f119c16ec1dafcbd6092e93aeb7df'],
  ['test/parallel/test-stream-iter-pipeto.js', '838817a3e7045c97025bba6b2ea2acea1047295d1b6432de1bcda084c10d114a'],
  ['test/parallel/test-stream-iter-pull-async.js', '02c39cc4850f47d6828760bf9bbe323fbe2d217357201b050f777bb3c1d4f279'],
  ['test/parallel/test-stream-iter-pull-sync.js', '1c840215c7b413c555fbcdb13484d4bd5972646115a79e2b8b9cba1d2b1a53a1'],
  ['test/parallel/test-stream-iter-push-backpressure.js', '67098c53919c31af63dffc8a9ea1a75a66e8ad644b92b116e011437de4381973'],
  ['test/parallel/test-stream-iter-push-basic.js', 'bcbef31879a80a5214a10466479349c9beaf7c931b4d88a4d22f66a86a334f3f'],
  ['test/parallel/test-stream-iter-push-writer.js', '78c46bdbed0bead04ce876cf00c9148ea4b4cc31966decfa660b749ac53d593e'],
  ['test/parallel/test-stream-iter-readable-interop.js', '625de0a10936f7737ba11f8b501bd3dd3057f306412f27e8b9530060aecb41ca'],
  ['test/parallel/test-stream-iter-resizable-buffers.js', '33670174a22bdd55f2f6d29632395af7ea56d691e3ddee603cc1cb24ec5b4c54'],
  ['test/parallel/test-stream-iter-share-async.js', '16ae05dcbe609accf93ba751fc4e9c6e9be9733e24944d22a82cd94280c17d42'],
  ['test/parallel/test-stream-iter-share-coverage.js', '8fb7f9a59bd8de29dadfc9673dc3a990671d85a2081ab8ddc2ac5ea2b5d2048d'],
  ['test/parallel/test-stream-iter-share-from.js', '2625c6af2400a4ba1e50e263a6e91312a9f428ee85bc9fdb59bf44596ddc8041'],
  ['test/parallel/test-stream-iter-share-sync.js', 'd821c6cfa2d24df22c8b34aa6ee72a03d06713a8d73bd7058066c1c353a11a68'],
  ['test/parallel/test-stream-iter-sharedarraybuffer.js', 'cf908660efe414b062df5b72f354e9b2f69ec0d543709ecd835e8848f5564cb0'],
  ['test/parallel/test-stream-iter-to-readable.js', '8c36d713b57b8f3c51d7b5d9261642380365a78b9c678b76538ba418819b86a6'],
  ['test/parallel/test-stream-iter-transform-compat.js', '469a205a25955d8bbaf19bf1f109760d02c5676f2c1bad2b5d0870a14d293d5f'],
  ['test/parallel/test-stream-iter-transform-coverage.js', '4a5498772c38c945b38bda9f0f3d95fee6f44c2955165ee905af251ea8af42d4'],
  ['test/parallel/test-stream-iter-transform-errors.js', 'f4654fed67776bfa824c2c890cb2f2dd4fd621a77175d6f322c09ef8e550c154'],
  ['test/parallel/test-stream-iter-transform-output.js', '1afb9b850468f41e28c95747da2794d9c55c346af97b127b3bd11ed44f3e243b'],
  ['test/parallel/test-stream-iter-transform-params.js', '42beeaa94329c7b8446dbc36bfa6d83f3d3a59f660a9fa7a1a1c79d36bd63168'],
  ['test/parallel/test-stream-iter-transform-roundtrip.js', '5eab12625c3d238338ba319165fedee206626e31f731354330ad09841dc9fea8'],
  ['test/parallel/test-stream-iter-transform-sync.js', '3657e72d0e34c6d47aeb07c596f5714d809bfc069209a08606046eb6fbe07570'],
  ['test/parallel/test-stream-iter-validation.js', '7cc7b0d3c2fbb9cd52576898d5a665eab908c974ff9ba9a56d4d09b90aabe2bc'],
  ['test/parallel/test-stream-iter-writable-from.js', '135fec0841a0b4e5dc97015c4da95550f3ee85efa23ccdd7a3ac8070cd9566fd'],
  ['test/parallel/test-stream-iter-writable-interop.js', 'e379c35de4517db0fe0a9f5f35eb8d48b8ea3d99f2ba6fa65bad61c092d51a31'],
  ['test/parallel/test-stream-iter-writer-reentrancy.js', '99f1a8c633c0e801198935eddaf78b8e59ca54ba575d94cd30ccc7cf8b88b33a'],
])
const iterImport = name => /^(?:node:)?(?:stream|zlib)\/iter$/.test(name)

// 这些模块图由脚本内存中的源码和显式链接器构建。锁版默认支持导入属性及静态源阶段语法。
const vmModuleFiles = new Map([
  ['test/parallel/test-vm-module-cached-data.js', 'abdeb7e3cbefdb9d84ea2f3d30b6f1db37d7f384543b84cf63072b46f87c5ceb'],
  ['test/parallel/test-vm-module-dynamic-namespace.js', 'a52aa1b1732ff21f4763119fe489798d2b6197e71a7a002a6c501106a0369266'],
  ['test/parallel/test-vm-module-evaluate-while-evaluating.js', 'f3ea064ed6c98582fb74ec427b6970b622da57c0a1b5b5b311c7e3b9074f1c02'],
  ['test/parallel/test-vm-module-hasasyncgraph.js', 'd3321612e39bca10d0069715c795b5efd2eb723765646ac74c3ce451a999e926'],
  ['test/parallel/test-vm-module-hastoplevelawait.js', '3a8e500f97b45b46b503731be26062c5fa0572c6250645b36f721068ca7b6259'],
  ['test/parallel/test-vm-module-import-meta.js', 'bc7bfd212883c33b8c664b8832f18feaad462cf3b358b62c4c91db8ec4fa7602'],
  ['test/parallel/test-vm-module-instantiate.js', '77889f9b5b2b44dd71dfc238f4e00cccd04e35c41503cbdd438e3804eb1156b1'],
  ['test/parallel/test-vm-module-link.js', 'a1b7d9282f4e1524835c551c7d2a83b48e601441faf3446e2b52badf41d07ce9'],
  ['test/parallel/test-vm-module-link-shared-deps.js', '65c581b594c9d1ddac8c92803084fab17d79ac94b8525e843d46e510e941cbff'],
  ['test/parallel/test-vm-module-linkmodulerequests.js', '552e922e6bab16e65679fafafa2c95488ebd042d8c66baef2ac6b5d3de986e72'],
  ['test/parallel/test-vm-module-linkmodulerequests-circular.js', '2fc84c4a4fa2091981efb38698bbd5af118a85e3496cf088f85f3e657a837c63'],
  ['test/parallel/test-vm-module-linkmodulerequests-deep.js', 'ecdfd643214ae81b85158fb36116a165eb4ec853feac73475056e4066f874e28'],
  ['test/parallel/test-vm-module-modulerequests.js', '281cd98b9f59e1623e4e9b44a88410399b41cfa390c705b258c78a1286597217'],
  ['test/parallel/test-vm-module-reevaluate.js', '38229f0682019d8190cc14bde8589fe4550d7417365da2b69cd1dc90bb8f9f1e'],
  ['test/parallel/test-vm-module-synthetic.js', '7912e0455ad36bfe7e5678292f88c3900c633c4af9c44f26e1d311523be2a7f5'],
])

// 仅涉及内存中的地址、规则、消息复制或默认值。没有连接、监听、DNS 查询或套接字收发。
const familyTimeout = 'test/parallel/test-net-autoselectfamily-attempt-timeout-default-value.js'
const addressFiles = new Map([
  ['test/parallel/test-net-isip.js', '26dc0603cb5d38cfd41b7ac2e8e16e2a8d3579c56b0445ecd905125674902580'],
  ['test/parallel/test-net-isipv4.js', '08ec3a8f141553f154b86adbba2a5b33c61a41aba85aa1632627bf125ba1d3a4'],
  ['test/parallel/test-net-isipv6.js', 'd2d15e14707a5a25d567f19e73fb4c505cd14e7f78cd1a0a5aae528dcc7c6865'],
  ['test/parallel/test-blocklist.js', 'db85ceb9c7a26c1cde5ba0fa0a3e11ca382ec350670774f4b0711fcab6d30086'],
  ['test/parallel/test-blocklist-clone.js', '7e067cb607730b021923c2dbb2b32725dbecbd244c8870104999ab8063116599'],
  [familyTimeout, 'ba0c40f38697fc7190c3177fc7d17ab8baba4411780e4241b1eb07d6f7c894b9'],
])
const eventSourceEnabled = 'test/parallel/test-eventsource.js'

// 受限模块只运行已审阅的本地操作。HTTP/2 握手使用自带的双工流，Inspector 仅连接当前会话，均不监听端口。
// 文件名和内容摘要必须同时匹配，上游更改需重新审阅。
const localOnly = new Map([
  ...addressFiles,
  [eventSourceEnabled, 'e107bba4754cce560bd720fbc58971f583a2bf5b17f40ee0c2bdf2c1641611fd'],
  ['test/parallel/test-eventsource-disabled.js', '525c6a924f170de182369dd8e825ca77ce5ebc65b305252e871384a645314386'],
  ...streamIterFiles,
  ...vmModuleFiles,
  ...watchFiles,
  ...localReadFiles,
  ['test/parallel/test-zlib-brotli-dictionary.js', '4ed378c2cf2f416665e129f5024b03415b0d1244b9352a49ddf7833d78973dc4'],
  ['test/parallel/test-perf-hooks-histogram-qrde.js', '117bb67bfd1ca75f9350b29792af1ea6182625b806aa1ae92c3c1c312ad672c8'],
  ['test/parallel/test-perf-hooks-histogram-qrde-oracle.js', '17e478e59a4637a520ec8372794f4d72d140de5f88f59c69bb439579a87e4a56'],
  ['test/parallel/test-perf-hooks-histogram-qrde-worker.js', '5785f372e881c5659e4a196613181fcebbe232f725841d415ebbde8c6fa6c6fd'],
  ['test/parallel/test-perf-hooks-histogram-snapshot.js', 'd0adfb6d96c22d50746d8db45be9baa0e480883fb93d8b8a42b973f3af2926c4'],
  // 只查询公开支持范围和重载参数，不生成密钥或执行被查询的算法。
  ['test/parallel/test-webcrypto-supports-receiver.js', 'fb381e7ed5d1108c3cdcbd2fa3700b3eddc330a204fa10b6c9ec834fe6e27328'],
  ['test/parallel/test-webcrypto-supports-overloads.js', '5ed503553cb0d6eb3347fd65de35f03e77e9ccd068fb04ba06a34864aa81739a'],
  // 锁定原文的本地事件、计时、数据及流测试，不需要网络或宿主目录。
  ['test/parallel/test-async-hooks-run-in-async-scope-caught-exception.js', '0114998e30f930326b0c739def9e58dd32c843627e1113e898a268521e853f39'],
  ['test/parallel/test-async-local-storage-deep-stack.js', '2a078949e1058ed4c2cefb2c145825a2b322d701de6354b83249ebe9ebc84860'],
  ['test/parallel/test-blob-createobjecturl.js', '5dc3b343d27be4b89d13cc50c036dd9236351e645800fb9359c0e6cb4dd1ab5b'],
  ['test/parallel/test-diff.js', 'da160def0e02d1aa73b870a6bc263cfc2b0de87d95e444ebfc64932cce71c4b1'],
  ['test/parallel/test-duplex-error.js', '824a74d509b49f3c518ee9fcf2156cb1444992deb59b7067713487fce1223eec'],
  ['test/parallel/test-eventemitter-asyncresource.js', 'c326af2291cbb337233271442f829575253b469ab2f909dd015ea60b69205615'],
  ['test/parallel/test-file.js', 'd5ad91bf3219830015f885e69aeb765c5b42cc133f12f5234a3bf8d6657e9149'],
  ['test/parallel/test-messagechannel.js', '596b301630262ea3ad1e7de74f8787314a320b7a0449c72673e600b9f0afef26'],
  ['test/parallel/test-messaging-string-tag.js', '3ce64521b7005e64245fd285248279f5f6bd906727081402cb247c6e286aaf2b'],
  ['test/parallel/test-next-tick-doesnt-hang.js', '78095b10f4962e03fdc93126a8d89878970a9d319af1a23930ebcf4f34cb8580'],
  ['test/parallel/test-performance-measure.js', '4ab713cf832b90adb9428d5a7dc98f2c719f3591cdbfa0caa597af91a27cedbe'],
  ['test/parallel/test-repl-history-dedup-multiline.js', '13a447d8b55bae73a51c963e0cfcd7b488b4f201dd91abec21bdd860d8706baa'],
  ['test/parallel/test-stream-err-multiple-callback-construction.js', 'cc132227958e0bb9fff071ae50e14652a248f7455d10b26e65e7c4e14fcdea3e'],
  ['test/parallel/test-stream-event-names.js', 'c97f2b2eb05af3c9eb819080a01a45c6fd0cf84b53a8f0bca89e0b0796d5f0a8'],
  ['test/parallel/test-stream-readable-from-web-termination.js', '9121236e7258cf3727f591fe07c43cd7764ad2b3566b8d9a8a128b34643a1364'],
  ['test/parallel/test-stream-readable-unobserved-eof-readable.js', 'cf9bd4045a62c46eaf244e31165a37a4673188a3f289005fe5b342dbaa7ea7f9'],
  ['test/parallel/test-stream-writable-end-cb-error.js', '9832b67ffeb25779a9b4096d91b74c5813047b1bb079356bb83236f82125c767'],
  ['test/parallel/test-stream2-readable-wrap-proxy-methods.js', 'dbc295fd04fb00d6e2c1f8e9bb46922925ac219ff61796948eea39a3cf81abdb'],
  ['test/parallel/test-stringbytes-external.js', '794847bfcefe02434772359ce8352ee25a36e38eeb20e6f844624d937ca7ed31'],
  ['test/parallel/test-timers.js', 'abdc0764a6007998bb65d3077f243dec9a20743c5f5e50f27f187c004e1f9203'],
  ['test/parallel/test-webstreams-decompression-reject-trailing.js', '0cb15d68b76a6732fdaab76491b4df2cca6c8633c33de2466597741e72522cc0'],
  ['test/parallel/test-webstreams-duplex-fromweb-writev-unhandled-rejection.js', 'aeaa9ea9b48bf5d79891d994c55e7090f867667f43e0759851fd12306fa66c37'],
  ['test/parallel/test-whatwg-transformstream-cancel-write-race.js', 'f199343f35beeb760667ae37ce4a4761745e9c32f351e1e018e4a8a60974eefc'],
  ['test/parallel/test-zlib-crc32.js', '4843610cef33bf352e2e9c8fc9b6368bafd6178d7891214000fa0035c451ee0a'],
  ['test/parallel/test-zlib-decode-strings.js', 'de0f10157436e6d1640daa61a16bb15bfa3d09ebec472c66a5dda2fea5932237'],
  ['test/parallel/test-zlib-deflate-raw-inherits.js', '67d08b1ee349d949bf56542b85eed57e079a338a026340f4dfbd5b3790ec3432'],
  ['test/parallel/test-zlib-flush-flags.js', 'be0b2f83a1fa0c5cc8710f08651e39dc3fe508f43f47f51ad6950206eee5fa17'],
  ['test/parallel/test-zlib-invalid-arg-value-brotli-compress.js', 'ce3a9834054fbc0da8b1af3268a8a468b216f7ef209a43ba9c00e70fb2a5faa4'],
  ['test/parallel/test-zlib-object-write.js', '7dfb30438f855b4e35d8ce083d14093da7030fe3129921727ce1c863580f9791'],
  ['test/parallel/test-zlib-reset-before-write.js', '0b3df7b300700cb19f7099e10813440ad8a98e6c425c9fa5dbe54061158bb978'],
  ['test/parallel/test-zlib-zero-windowBits.js', 'be02791fcc7288eaa6dbdf2386e4eaf89a7eb1f5e5a749f52d24238372b6ec4b'],
  ['test/parallel/test-zlib-zstd-dictionary.js', 'ca7424613e812af07eb25585556ec60b12616d744b549f33c0b0f50102ffa68c'],
  [invalidDataUrls, '0f286267403b28d4ad8aba8fda31a50fba18592709ddf9480e6ca9ed886a6554'],
  ['test/es-module/test-vm-compile-function-lineoffset.js', '7710e74914890da09aa1f9fcd6a22dd064b82d2362e7bb7335e9032c40b98c69'],
  ['test/parallel/test-runner-aliases.js', '91f19b133af9743b885dbbdf1adc5c3dc9e9dd8b9acdac0ab2aa7cfb75ea22d7'],
  ['test/parallel/test-repl-recoverable.js', 'c8501a61753976815f7f3611b14bea7180f9515209fe249b18e1a784042af3b1'],
  ['test/parallel/test-repl-colors.js', '8d6aa82f2569d3c3cac9e17452a692f5461523d8e93f6ac48c384b12181a002a'],
  ['test/parallel/test-vm-not-strict.js', 'fd900984f1d49b591c8728d0886af5a328419ed6a297a4deca3969bdd14741ed'],
  ['test/parallel/test-vm-set-property-proxy.js', '7f08c015f799f030dc4cfdbbc921e8477ef7b0acff9c6c0b4eff341c28618ef6'],
  // 仅构造 HTTP 输出消息或写入内存 Writable，不启动服务器、不拨号。
  ['test/parallel/test-http-outgoing-proto.js', 'dbe1400a2a32fe8c002ffb7eccb35ae2578ae0eb77150c95dda5d436f163e0ea'],
  ['test/parallel/test-http-outgoing-message-inheritance.js', '8747ca3f620ec71eac6ebd03d4aa602b9d946721270b991a0078076b293bbfd5'],
  // 只读取 worker_threads.isMainThread，端口 99999 必须在创建监听器之前被拒绝。
  ['test/parallel/test-inspector-open-port-integer-overflow.js', 'a74e9f302f7088e2b9ab3e203416df87ccba401f2ea950b1b037eb2f5e9c9c61'],
  ['test/parallel/test-tty-stdin-pipe.js', '71668ef2ea41ec5fdf0c4b4ea3a3c55fe7dfa0d15a7bc01b781f420534f9b288'],
  ['test/parallel/test-buffer-bytelength.js', '490471f924089357484db16e594bf11c5316a34a3abc145d6d561eb2bd34afd2'],
  ['test/parallel/test-buffer-from.js', '57a051541f292810da965a6ba608007de9c141b01c86cfc571adff82725bd160'],
  ['test/parallel/test-intl-v8BreakIterator.js', '76b6b1cfe553c19da8fa43ece331d3309c5a0d134c3dd398efa8c2997da18e2b'],
  ['test/parallel/test-vm-options-validation.js', '7c39fe464304216b1cc687b5af4bad81e9095871ef7be58c57fc41e3948fb916'],
  ['test/parallel/test-querystring.js', 'b58e3b0716623cb0af626410022cfae7299bda1bca109a8454defdbef032dc41'],
  ['test/parallel/test-vm-create-context-arg.js', '9daf25c4cac8a1ec86184c0456708ce96f3752825e6f82dee84b58ea79aa27b4'],
  ['test/parallel/test-vm-create-context-circular-reference.js', 'fca6f2d0235c1d754ac6b6d51964af44cb722f025e612b7a312ce4a594bec78e'],
  ['test/parallel/test-vm-data-property-writable.js', '341a163091457d86d20af2c46f9e7eb9c9a0ee9852f243b0a05242bb87889c2a'],
  ['test/parallel/test-vm-deleting-property.js', '963d327748f6654f3d138c18daf2fa01d8299ca5474f4ba85486700f637b6f79'],
  ['test/parallel/test-vm-function-redefinition.js', '2870eb7aa7a4462d4331b4fc17a426990df091ca217af9b0b59f84b2f409964a'],
  ['test/parallel/test-vm-global-configurable-properties.js', '3bbead7df3643f5cf32c2f04e2a290334349cbb99a1f096d94b83cdb48d28329'],
  ['test/parallel/test-vm-global-contextual-store.js', '00777375f84a494e251628a2a7978691232d8c53fd984b9894cb5f19935960b6'],
  ['test/parallel/test-vm-global-identity.js', 'f32973e20f83f13590466a374b9b8bdc97dbeae7050716903f3fa284915a6c56'],
  ['test/parallel/test-vm-global-non-writable-properties.js', '08b6223a60cacbbd80b769ffa32264a698b78bef38291ddc5386c9c04938ff5e'],
  ['test/parallel/test-vm-indexed-properties.js', '84d1dbebfa5f187294552e6802ad375df05d2d1d22c355464fea47a3d969004a'],
  ['test/parallel/test-vm-is-context.js', '4996f64a36f0d913c82694b36fd19618992eb3ec6e13145804e263b50a56c4e0'],
  ['test/parallel/test-vm-preserves-property.js', '060fda6ee00e623ce30928164189613dd4ce3e4b3603864ad2b528c9354c85f5'],
  ['test/parallel/test-vm-strict-assign.js', '9635a6c2e577fc51689bdf4ea1d16ce1875765a3598206d7d01e414d239ab547'],
  ['test/parallel/test-vm-strict-mode.js', '832b3a3881781effbf40822ec1e3af3a75e40e46e552e45ce25e7216e0491379'],
  ['test/parallel/test-http2-perform-server-handshake.js', 'b49fce8db6c2006ecf59b21b23e73069dd16bfa475bead0c0b19a5dc8afa3c2b'],
  ['test/parallel/test-inspector-module.js', '69ea9d74aef65e0d44e3aa65263a9dfe5ca900147202830644eb7dd8097789b0'],
  ['test/parallel/test-v8-startup-snapshot-api.js', '07862d128aa356f66cb070789e68f65828842fc2dc6e759b7073f08dc486bcf1'],
  ['test/parallel/test-file-validate-mode-flag.js', 'fbf79aa9b680769fd9895b4a8e75fd18997649ef7b1483d7116647db3cd8f922'],
  ['test/parallel/test-fs-buffertype-writesync.js', 'ccde529acb830e75686b2b2e2f4a7f5f48d6b332bd990387dae0d1d50f37ee0e'],
  ['test/parallel/test-fs-chown-type-check.js', '5e2c3b8fde40516b408632caead66d299a748216894dc443988dcc86e0e96229'],
  ['test/parallel/test-fs-fchmod.js', '0d90901ab3b54a6c5c0b4b8caa15e6df3622a595a0c2bb03a771ade02b745b4e'],
  ['test/parallel/test-fs-fchown.js', '9cf1a16c60bca45d8da638d0b31723643a80885d87cb772d8f1b6df59858554f'],
  ['test/parallel/test-fs-null-bytes.js', '3e68f1d4f220a51486d138e40dd6783a0c60cc2b271154a73e9383aa9d2b2655'],
  ['test/parallel/test-fs-constants.js', '2d7f389c601e1c3f0d9e13fa20de60244ac7c7fa829f3a6378432bd3d7ccb764'],
  ['test/parallel/test-fs-mkdtemp-prefix-check.js', '05a9f89ae18b39a192b382843105ff1dc8678eb0ceff3d1306e8cc0f50126875'],
  ['test/parallel/test-fs-promises-exists.js', 'b130d3309350ff36d05a804f4986b50d0f46ff392dc7ff58f956ee9c3b9bc223'],
  ['test/parallel/test-fs-promises-statfs-validate-path.js', '16920a804765b7a66e0cdbfb9ae88b53826ca5925ddbd63e622876fd344f6b65'],
  ['test/parallel/test-fs-read-file-assert-encoding.js', 'd2d6698995c860226543271747859b9bfe0859df33c5ac88d9756a1a679bbc39'],
  ['test/parallel/test-fs-readlink-type-check.js', 'f877bca38486af032fc81bed430000bd28063472259c420b9d55665037b5ca55'],
  ['test/parallel/test-fs-rename-type-check.js', 'dcdd39d61f755b9de58db7909841f84dbd8872ba39d18aa4d18817d79603ea40'],
  ['test/parallel/test-fs-rmdir-type-check.js', 'd478ba0b4dfdb462e9c1c5753c0867252aa69da8fc38746312ce1da390937308'],
  ['test/parallel/test-fs-unlink-type-check.js', 'b0f4c39a55421e4c64ddfb43c7f2fb8672d1a4cd5b044ef73f221f0ad2088c45'],
  ['test/parallel/test-fs-write-no-fd.js', '179a237ab97fdbcf7cdb9e5b05faeefe8ba9cd9edd5791392bb6c89ee130a9af'],
  ['test/parallel/test-v8-deserialize-buffer.js', '2a670b9a140d114675ef4225acce11367cd59524657968d1ab63c9145bf3743a'],
  ['test/parallel/test-vm-new-script-this-context.js', '478800a1554845403480fcbcab0d03deaba92634b7da419bb0248cce53f0d44e'],
  ['test/parallel/test-vm-static-this.js', 'f6c28a13ad9adc184cfb52d01b0c35a2fa0cffc667eaf4b49c6989ec81b13816'],
  ['test/parallel/test-vm-script-throw-in-tostring.js', '4569969d2c5544e67dde7d6b83f581dcadcb58069e240a1196dbcf86a2c40267'],
  ['test/parallel/test-vm-source-map-url.js', '9d6d11265542830458e5df0eb040af2ab92c7b9a8dab4b673ad0b709ce036cd4'],
  ['test/parallel/test-http2-getpackedsettings.js', '25e8aa1bb62ef17d708170d6056cbab6669f91652b720a22b0dba892a78a1587'],
  ['test/parallel/test-cluster-setup-primary-argv.js', '8937d9f285364353d1d2b2e6094e042db57e47c8fd7f0b843983f713d3107c2f'],
  ['test/parallel/test-cluster-setup-primary-emit.js', '96e3240897543b36a32ecdbf7dd9bc5a353c252a6b617c589bf4422c5273eaa5'],
  ['test/parallel/test-cluster-setup-primary-cumulative.js', '5b06d9a66e3f7bc97cb14fa986cc5718bb10479b943f62c307e6a1fa0d55fd9e'],
  ['test/parallel/test-cluster-setup-primary-multiple.js', '5a234201296b1a7d8690ea19b7f389c82047a934a5de3ae9f9b35f4b06a13318'],
  ['test/parallel/test-cluster-disconnect-with-no-workers.js', '22e2c326751d30b733531566545bd89f3d74a2eb8f8b72c47619bf48e336a9dd'],
])

for (const name of [
  'abortsignal-any', 'events-add-abort-listener', 'perf-hooks-timerify-histogram-async', 'performance-timeline',
  'stream-iterator-helpers-test262-tests', 'stream-some-find-every', 'whatwg-readablestream',
]) {
  portable.add('test/parallel/test-' + name + '.mjs')
}

const compatibleImports = new Set([
  'process', 'fs', 'fs/promises', 'http', 'inspector', 'worker_threads', 'repl',
  '_stream_duplex', '_stream_passthrough', '_stream_readable', '_stream_transform', '_stream_writable',
  'assert', 'assert/strict', 'async_hooks', 'buffer', 'diagnostics_channel', 'domain', 'events',
  'path', 'path/posix', 'path/win32', 'querystring', 'stream', 'stream/web', 'string_decoder',
  'test', 'url', 'util', 'util/types', 'os', 'zlib', 'console', 'http2', 'cluster', 'vm', 'v8',
  'timers', 'timers/promises', 'stream/promises', 'readline', 'module', 'perf_hooks', 'sea', 'punycode',
])
const fixtureFiles = new Map([
  ['test/parallel/test-perf-hooks-histogram-qrde-oracle.js', ['qrde-r-oracle.json']],
  ['test/parallel/test-mime-whatwg.js', ['mime-whatwg.js', 'mime-whatwg-generated.js']],
  ['test/parallel/test-whatwg-url-custom-parsing.js', ['wpt/url/resources/urltestdata.json', 'url-tests-additional.js']],
  ['test/parallel/test-whatwg-url-custom-searchparams.js', ['url-searchparams.js']],
  ['test/parallel/test-whatwg-url-custom-setters.js', ['url-setter-tests-additional.js']],
])
const globals = new Set([
  'Buffer', 'URL', 'URLPattern', 'URLSearchParams', 'TextDecoder', 'TextEncoder', 'Event', 'EventTarget',
  'AbortSignal', 'AbortController', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'setImmediate', 'clearImmediate', 'structuredClone', 'fetch', 'Headers', 'Request', 'Response', 'CustomEvent',
  'DOMException', 'ReadableStream', 'ReadableStreamDefaultReader', 'ReadableStreamBYOBReader', 'ReadableStreamBYOBRequest',
  'ReadableByteStreamController', 'ReadableStreamDefaultController', 'TransformStream', 'TransformStreamDefaultController',
  'WritableStream', 'WritableStreamDefaultWriter', 'WritableStreamDefaultController', 'ByteLengthQueuingStrategy',
  'CountQueuingStrategy', 'CompressionStream', 'DecompressionStream', 'atob', 'btoa',
])
const digest = source => createHash('sha256').update(source).digest('hex')
const canonical = name => name.startsWith('node:') ? name : 'node:' + name

function syntax(source, filename) {
  const options = { ecmaVersion: 'latest', ranges: true, allowHashBang: true }
  if (!filename.endsWith('.mjs')) {
    try {
      return parse(source, { ...options, sourceType: 'script', allowReturnOutsideFunction: true })
    } catch {
      // 部分 .js 文件通过文件头或包清单指定模块语法。
    }
  }
  return parse(source, { ...options, sourceType: 'module' })
}

function visit(node, callback, parent) {
  callback(node, parent)
  for (const [key, value] of Object.entries(node)) {
    if (key === 'property' && !node.computed || key === 'key' && !node.computed || key === 'id' || key === 'specifiers') continue
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) visit(child, callback, node)
    } else if (value?.type) visit(value, callback, node)
  }
}

function lexicalBindings(program) {
  const scopes = analyze(program, { ecmaVersion: 2025, sourceType: program.sourceType, optimistic: true, ignoreEval: true })
  const bindings = new WeakMap()
  for (const scope of scopes.scopes) {
    for (const variable of scope.variables) {
      for (const id of variable.identifiers) bindings.set(id, variable)
    }
    for (const ref of scope.references) if (ref.resolved) bindings.set(ref.identifier, ref.resolved)
  }
  return bindings
}

// 不加载被扫描的模块。只跟踪静态字符串、词法绑定和可确定的成员路径。
function inspectProgram(program) {
  const bindings = lexicalBindings(program)
  const aliases = new Map()
  const imports = new Set()
  const modules = new Set()
  const apis = new Set()
  let dynamic = false
  function dependency(node) {
    const name = node?.value
    if (typeof name !== 'string') {
      dynamic = true
      return
    }
    imports.add(name)
    if (isBuiltin(name) || iterImport(name)) {
      const id = canonical(name)
      modules.add(id)
      return id
    }
  }
  function bind(id, path) {
    if (!path) return
    if (id.type === 'Identifier') {
      const variable = bindings.get(id)
      if (variable && !variable.references.some(ref => ref.isWrite() && !ref.init)) aliases.set(variable, path)
    } else if (id.type === 'ObjectPattern') {
      for (const field of id.properties) {
        const key = field.computed ? field.key?.value : field.key?.name ?? field.key?.value
        if (typeof key === 'string') bind(field.value, path + '.' + key)
      }
    }
  }
  function origin(node) {
    if (!node) return
    if (node.type === 'Identifier') {
      const binding = bindings.get(node)
      if (binding) return aliases.get(binding)
      if (node.name === 'Buffer') return 'node:buffer.Buffer'
      if (node.name === 'process' || node.name === 'console') return 'node:' + node.name
      if (globals.has(node.name)) return 'global.' + node.name
    }
    if (node.type === 'CallExpression' && node.callee.name === 'require' && !bindings.has(node.callee)) {
      return dependency(node.arguments[0])
    }
    if (node.type === 'AwaitExpression' || node.type === 'ChainExpression') return origin(node.argument ?? node.expression)
    if (node.type === 'ImportExpression') return dependency(node.source)
    if (node.type === 'NewExpression') {
      const type = origin(node.callee)
      if (type) return type + '.prototype'
    }
    if (node.type === 'MemberExpression') {
      const base = origin(node.object)
      const key = !node.computed ? node.property.name : node.property.value
      if (base && typeof key === 'string') return base + '.' + key
    }
  }
  visit(program, (node, parent) => {
    if (node.type === 'ImportDeclaration') {
      const mod = dependency(node.source)
      for (const field of node.specifiers) {
        const name = field.imported?.name ?? field.imported?.value
        if (mod) bind(field.local, name ? mod + '.' + name : mod)
      }
    } else if (node.type === 'VariableDeclarator') bind(node.id, origin(node.init))
    else if (node.type === 'ExportAllDeclaration' || (node.type === 'ExportNamedDeclaration' && node.source)) {
      dependency(node.source)
    }
    if (node.type === 'MemberExpression' || node.type === 'Identifier' || node.type === 'CallExpression' ||
        node.type === 'ImportExpression') {
      const name = origin(node)
      if (name?.startsWith('node:')) modules.add(name.split('.')[0])
      if (name?.includes('.') && !(parent?.type === 'MemberExpression' && parent.object === node)) apis.add(name)
    }
  })
  return { modules: [...modules].sort(), apis: [...apis].sort(), imports: [...imports].sort(), dynamic }
}

function classify(filename, source, entry) {
  const has = pattern => entry.imports.some(name => pattern.test(name.replace(/^node:/, '')))
  if (/^test\/(?:addons|js-native-api|node-api|ffi|embedding)\//.test(filename) || /\.node\b/.test(filename) || has(/\.node$/)) {
    return ['native-addon', '需要原生扩展或嵌入接口']
  }
  const verifiedLocal = localOnly.get(filename) === entry.sha256
  const addresses = verifiedLocal && addressFiles.has(filename)
  const iter = verifiedLocal && streamIterFiles.has(filename)
  const vmModule = verifiedLocal && vmModuleFiles.has(filename)
  if (filename === 'test/parallel/test-stream-iter-broadcast-waiter-cleanup.js') {
    return ['v8-specific', '需要 --expose-gc 强制垃圾回收并读取 V8 堆占用']
  }
  if (filename === 'test/parallel/test-stream-iter-disabled.js' ||
      filename === 'test/parallel/test-stream-iter-readable-interop-disabled.js') {
    return ['permission', '需要用 spawnPromisified 启动不同选项的 Node.js CLI 子进程']
  }
  if (/^test\/internet\//.test(filename) || has(/^(?:https|tls|dgram|dns)(?:\/|$)/) ||
      (!addresses && has(/^net(?:\/|$)/)) ||
      (!verifiedLocal && has(/^(?:http|http2)(?:\/|$)/))) {
    return ['network', '需要单独控制网络、端口或证书']
  }
  if (/^test\/(?:pseudo-tty|system-ca|overlapped-checker)\//.test(filename) || has(/^tty$/) || /-(?:win32|darwin|linux|windows)-only/.test(filename)) {
    return ['platform-specific', '依赖指定系统或终端']
  }
  if ((!verifiedLocal && has(/^(?:vm|v8|inspector)(?:\/|$)/)) ||
      /--(?:expose-gc|allow-natives-syntax)|\binternalBinding\(['"]v8/.test(source)) {
    return ['v8-specific', '依赖 V8 或独立执行环境']
  }
  if (has(/^internal(?:\/|$)/) || /\binternalBinding\s*\(|\bprocess\.(?:binding|_linkedBinding)\s*\(/.test(source)) {
    return ['internal', '依赖 Node 内部接口']
  }
  if (has(/^child_process(?:\/|$)/) || /test-permission-/.test(filename) ||
      (!verifiedLocal && has(/^(?:worker_threads|cluster|fs)(?:\/|$)/))) {
    return ['permission', '需要授权目录、进程或专用隔离配置']
  }
  if (entry.flags.some(flag => !['--no-warnings', '--pending-deprecation'].includes(flag) &&
      !(verifiedLocal && filename === eventSourceEnabled && flag === eventSourceFlag) &&
      !(iter && flag === streamIteratorFlag) &&
      !(vmModule && [vmModulesFlag, '--harmony-import-attributes', '--js-source-phase-imports'].includes(flag)))) {
    return ['unsupported', '需要 Node 启动参数']
  }
  if (entry.dynamic && !fixtureFiles.has(filename)) return ['unsupported', '存在动态模块路径']
  if (!portable.has(filename) && !verifiedLocal) return ['untested', '尚未审阅执行条件']
  if (entry.imports.some(name => !compatibleImports.has(name.replace(/^node:/, '')) &&
      !(addresses && name === 'net') &&
      !(iter && iterImport(name)) &&
      !(verifiedLocal && localReadFiles.has(filename) && name === '../common/tmpdir') &&
      !(verifiedLocal && filename === invalidDataUrls && name.startsWith('data:')) &&
      !['../common', '../common/index.mjs', '../common/fixtures', '../common/wpt', '../common/arraystream', '../common/hijackstdio'].includes(name))) {
    return ['unsupported', '需要额外模块或测试辅助文件']
  }
  return ['portable']
}

function scan(filename, source) {
  const id = 'official/' + filename
  const flags = source.match(/^\/\/\s*Flags:\s*([^\r\n]*)/m)?.[1].trim().split(/\s+/) ?? []
  const conditional = /\bskip\s*:|\bprocess\.(?:env\.TERM|platform)\b|\bcommon\.(?:isWindows|enoughTestMem|hasIntl|skip|skipIfInspectorDisabled)\b/.test(source) ||
    /\{[^{}]*\b(?:isWindows|enoughTestMem|hasIntl|skip)\b[^{}]*\}\s*=\s*require\(['"]\.\.\/common['"]\)/.test(source)
  const entry = { id, filename, flags, sha256: digest(source), conditional }
  try {
    const program = syntax(source, filename)
    Object.assign(entry, inspectProgram(program))
    const [category, reason] = classify(filename, source, entry)
    return { ...entry, category, runnable: category === 'portable', reason }
  } catch (error) {
    return { ...entry, modules: [], apis: [], imports: [], category: 'unsupported', runnable: false, reason: '无法静态解析: ' + error.message }
  }
}

async function* testFiles(sourceDir, folder = 'test') {
  const entries = await readdir(join(sourceDir, folder), { withFileTypes: true })
  for (const entry of entries) {
    const name = entry.name
    const filename = folder + '/' + name
    if (entry.isDirectory() && !['fixtures', 'common', 'node_modules', 'build', '.git'].includes(name)) {
      yield* testFiles(sourceDir, filename)
    } else if (entry.isFile() && /^test(?:[-.].*)?\.(?:js|mjs|cjs)$/.test(name)) yield filename
  }
}

export async function discoverOfficial(sourceDir) {
  const tests = []
  for await (const filename of testFiles(sourceDir)) {
    tests.push(scan(filename, await readFile(join(sourceDir, filename), 'utf8')))
  }
  tests.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0)
  const byModule = Object.create(null)
  for (const test of tests) for (const id of test.modules) (byModule[id] ??= []).push(test.id)
  return { tests, byModule }
}

// 只适配已审阅、仅静态导入只读绑定的模块脚本。内置模块仍由执行端 import，测试辅助模块由当前控制器提供。
function importStatement(node) {
  if (node.attributes?.length) throw Error('Unsupported import attributes')
  const name = node.source.value
  const loader = name === '../common/index.mjs' ? 'require("../common")' :
    name === 'node:test' ? 'require("node:test")' : 'await import(' + JSON.stringify(name) + ')'
  if (!node.specifiers.length) return loader + ';'
  const fields = node.specifiers.map(binding => {
    if (binding.type === 'ImportNamespaceSpecifier') {
      if (node.specifiers.length !== 1) throw Error('Unsupported combined namespace import')
      return binding.local.name
    }
    const key = binding.type === 'ImportDefaultSpecifier' ? 'default' : binding.imported.name
    return key + ': ' + binding.local.name
  })
  const pattern = node.specifiers[0].type === 'ImportNamespaceSpecifier' ? fields[0] : '{ ' + fields.join(', ') + ' }'
  return 'const ' + pattern + ' = ' + loader + ';'
}

// 只在同源文件已装入的用例中使用实际文件路径，原脚本的严格模式和断言保持原样。
function mountedSource(run, file) {
  return (load, filename, dirname, observe) => {
    const path = load('node:path')
    const absolute = path.resolve(file)
    load('../common').isIBMi = load('node:os').type() === 'OS400'
    return run(load, absolute, path.dirname(absolute), observe)
  }
}

function readFixture(run) {
  return async (load, filename, dirname, observe) => {
    const path = load('node:path')
    let directory
    const temporary = {
      refresh() { directory = load('node:fs').mkdtempSync('read-test-') },
      get path() { return path.resolve(directory) },
      resolve(...parts) { return path.resolve(directory, ...parts) },
    }
    const fixtures = { path: (...parts) => path.resolve(dirname, '../fixtures', ...parts) }
    const requireTest = id => id === '../common/tmpdir' ? temporary : id === '../common/fixtures' ? fixtures : load(id)
    await run(requireTest, filename, dirname, observe)
    // 回调版 readFile 的打开、读取和关闭可以横跨多轮事件循环。
    while (process.getActiveResourcesInfo().includes('FSReqCallback')) {
      await new Promise(resolve => setImmediate(resolve))
    }
  }
}

// REPL 在独立引擎完成最后一行后才退出。按实际在途请求等待，不用固定延迟猜测执行时间。
function waitForContext(run) {
  return async (...args) => {
    await run(...args)
    await new Promise(resolve => setImmediate(resolve))
    while (process.getActiveResourcesInfo().includes('HostFunction')) {
      await new Promise(resolve => setImmediate(resolve))
    }
  }
}

// 只提取实际依赖的纯函数。上游断言留在原文件中，不修改预期、不把整个 test/common 的进程副作用带入应用。
export async function officialCases(sourceDir, catalog) {
  const source = await readFile(join(sourceDir, 'test/common/index.js'), 'utf8')
  const helpers = syntax(source, 'index.js').body.filter(node => node.type === 'FunctionDeclaration' &&
    ['invalidArgTypeHelper', 'getArrayBufferViews', 'getBufferSources', 'expectWarning', '_expectWarning',
      'allowGlobals', 'skipIfInspectorDisabled'].includes(node.id.name))
  const selected = []
  for (const item of catalog.tests) {
    const { id, filename, modules, apis, flags } = item
    if (!item.runnable || (!portable.has(filename) && localOnly.get(filename) !== item.sha256)) continue
    const original = await readFile(join(sourceDir, filename), 'utf8')
    if (digest(original) !== item.sha256) throw Error('Test changed after discovery: ' + filename)
    const required = helpers.filter(node => original.includes(node.id.name.replace(/^_/, '')) ||
      (node.id.name === 'getArrayBufferViews' && original.includes('getBufferSources')))
    const setup = required.map(node =>
      source.slice(node.start, node.end) + '\ncommon.' + node.id.name + ' = ' + node.id.name + ';')
    if (filename === familyTimeout) {
      // 与该版 test/common 的初始化一致，从当前默认值计算，原用例独立检查结果。
      const init = 'net.setDefaultAutoSelectFamilyAttemptTimeout(platformTimeout(net.getDefaultAutoSelectFamilyAttemptTimeout() * 10));'
      if (!source.includes(init)) throw Error('Unknown family timeout setup')
      setup.push('{ const net = load("node:net"); const { platformTimeout } = common; ' + init + ' }')
    }
    const resources = new Map()
    for (const name of ['arraystream', 'hijackstdio']) {
      if (item.imports.includes('../common/' + name)) {
        resources.set('test/common/' + name + '.js', JSON.stringify('../common/' + name))
      }
    }
    for (const fixture of fixtureFiles.get(filename) ?? []) {
      resources.set(join('test', 'fixtures', fixture), 'requireModule("../common/fixtures").path(' + JSON.stringify(fixture) + ')')
    }
    for (const [target, key] of resources) {
      const data = await readFile(join(sourceDir, target), 'utf8')
      if (target.endsWith('.json')) setup.push('fixtureData.set(' + key + ', ' + JSON.stringify(data) + ')')
      const code = target.endsWith('.json') ? 'module.exports = JSON.parse(' + JSON.stringify(data) + ')' : data
      setup.push('{ const module = {exports:{}}; (function(module,require){\n' + code +
        '\n})(module,load); fixtures.set(' + key + ',module.exports) }')
    }
    const support = officialHarness.toString().replace('/* official helpers */', () => setup.join('\n'))
    // 原测试依赖进程处理未捕获的拒绝。记录独立调用产生的 Promise，在收尾时统一等待，
    // 不提前 await 以免改变后续断言观察到的同步状态。
    let observe = '__observePromise'
    while (original.includes(observe)) observe += '_'
    const insertions = []
    const program = syntax(original, filename)
    const bindings = lexicalBindings(program)
    // 独立上下文和首次使用同步 WASM 编解码器都依赖直接 require，同名形参会遮蔽宿主调用分析。
    // 仅重定向测试辅助模块，保留业务模块加载、执行顺序与断言原文。
    const testsRunner = filename === 'test/parallel/test-runner-aliases.js'
    const directRequire = testsRunner || modules.includes('node:zlib/iter') ||
      apis.some(name => /^node:zlib\.(?:brotliCompress|brotliDecompress|zstdCompress|zstdDecompress)Sync$/.test(name)) ||
      apis.some(name => /^node:vm\.(?:Script\.prototype\.)?runIn(?:New)?Context$/.test(name))
    let loader = 'require'
    if (directRequire) {
      loader = '__testRequire'
      while (original.includes(loader)) loader += '_'
    }
    const prelude = []
    if (filename.endsWith('.mjs')) {
      prelude.push('"use strict";')
      for (const node of program.body) {
        if (node.type !== 'ImportDeclaration') continue
        prelude.push(importStatement(node))
        insertions.push([node.start, '', node.end])
      }
    }
    visit(program, statement => {
      const dependency = statement.arguments?.[0]?.value
      if (directRequire && statement.type === 'CallExpression' && statement.callee.name === 'require' &&
          !bindings.has(statement.callee) && (/^\.\.\/common(?:\/|$)/.test(dependency) ||
            !testsRunner && dependency === 'node:test')) {
        insertions.push([statement.callee.start, loader, statement.callee.end])
      }
      if (statement.type !== 'ExpressionStatement' || statement.expression.type !== 'CallExpression') return
      const { callee, start, end } = statement.expression
      const asyncBinding = bindings.get(callee)?.defs.some(({ node }) => node.async || node.init?.async)
      if (!asyncBinding && !callee.async &&
          !['then', 'catch', 'finally', 'tracePromise', 'rejects', 'doesNotReject'].includes(callee.property?.name)) return
      insertions.push([start, observe + '('], [end, ')'])
    })
    // 回调里也可能有独立的异步断言。按原始位置逆序插入两端，保证嵌套表达式互不覆盖。
    let body = original
    for (const [offset, text, end = offset] of insertions.sort((a, b) => b[0] - a[0])) {
      body = body.slice(0, offset) + text + body.slice(end)
    }
    if (prelude.length) body = prelude.join('\n') + '\n' + body
    let execute = 'async function(' + loader + ',__filename,__dirname,' + observe + '){\n' + body + '\n}'
    // 原始脚本从同步顶层启动。若从 Promise 回调启动，微任务会先于 nextTick 排空，
    // 从而改变流的预读和分块顺序。两端都从独立的事件循环回合调用原测试。
    if (streamIterFiles.has(filename)) {
      execute = '(...args) => new Promise((resolve, reject) => setImmediate(() => (' + execute + ')(...args).then(resolve, reject)))'
    }
    if (filename === 'test/parallel/test-repl-colors.js') execute = '(' + waitForContext.toString() + ')(' + execute + ')'
    const files = {}
    if (watchFiles.has(filename) || localReadFiles.has(filename)) {
      const path = 'upstream/' + filename
      files.mode = 'memory'
      files.fixtures = [{ path, base64: Buffer.from(original).toString('base64') }]
      if (localReadFiles.has(filename)) {
        if (item.imports.includes('../common/fixtures')) {
          const bytes = await readFile(join(sourceDir, 'test/fixtures/empty.txt'))
          if (bytes.length) throw Error('Expected empty.txt to be empty')
          files.fixtures.push({ path: 'upstream/test/fixtures/empty.txt', base64: bytes.toString('base64') })
        }
        execute = '(' + readFixture.toString() + ')(' + execute + ')'
      }
      execute = '(' + mountedSource.toString() + ')(' + execute + ',' + JSON.stringify(path) + ')'
    }
    selected.push({
      id, filename, flags, category: 'official', conditional: item.conditional, sha256: item.sha256,
      // 只有直接加载真实 node:test 并检查其本身的用例记录该模块，控制器代为分发的调用仍不计入。
      modules: testsRunner ? modules : modules.filter(name => name !== 'node:test'),
      apis: testsRunner ? apis : apis.filter(name => !name.startsWith('node:test.')),
      ...files,
      source: 'return await (' + support + ')(require,' + JSON.stringify(filename) + ',' + modules.includes('node:zlib') +
        ',' + apis.includes('node:process.getActiveResourcesInfo') + ')(' + execute + ')',
    })
  }
  return selected
}
