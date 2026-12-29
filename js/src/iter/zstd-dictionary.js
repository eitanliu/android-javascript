import { Module } from '../../node_modules/@bokuweb/zstd-wasm/dist/esm/module.js'

// 复用会话自己的 Zstd 实例。仅在外层加载器完成初始化后调用这些导出。
function codecError(errno) {
  const names = {
    10: ['prefix_unknown', 'Unknown frame descriptor'],
    20: ['corruption_detected', 'Data corruption detected'],
    22: ['checksum_wrong', "Restored data doesn't match checksum"],
    30: ['dictionary_corrupted', 'Dictionary is corrupted'],
    32: ['dictionary_wrong', 'Dictionary mismatch'],
    64: ['memory_allocation', 'Allocation error : not enough memory'],
    70: ['dstSize_tooSmall', 'Destination buffer is too small'],
    72: ['srcSize_wrong', 'Src size is incorrect'],
  }
  const [name, message] = names[errno] ?? ['GENERIC', 'Zstd operation failed']
  return Object.assign(new Error(message), { errno, code: 'ZSTD_error_' + name })
}

function allocate(size) {
  // _malloc 的参数是 wasm32 size_t。拒绝地址回绕，实际可用内存由当前实例决定。
  if (!Number.isSafeInteger(size) || size < 0 || size > 0xffffffff) throw codecError(64)
  const address = Module._malloc(Math.max(1, size))
  if (!address) throw codecError(64)
  return address
}

function transform(input, dictionary, encode, level) {
  if (!Module) {
    throw Object.assign(new Error('Zstd dictionaries require WebAssembly'), { code: 'ERR_METHOD_NOT_IMPLEMENTED' })
  }
  const context = encode ? Module._ZSTD_createCCtx() : Module._ZSTD_createDCtx()
  if (!context) throw codecError(64)
  let source
  let dict
  try {
    source = allocate(input.length)
    dict = allocate(dictionary.length)
    Module.HEAPU8.set(input, source)
    Module.HEAPU8.set(dictionary, dict)
    const declared = encode ? Module._ZSTD_compressBound(input.length)
      : Number(Module._ZSTD_getFrameContentSize(source, input.length))
    if (declared === -2) throw codecError(10)
    const limit = declared < 0 ? Infinity : declared
    // 未知原始长度时从一个 Zstd 块起步。只在目标空间不足时扩容，每次重试前释放原输出区。
    let size = encode ? declared : Math.min(limit, Math.max(128 * 1024, input.length))
    for (;;) {
      const output = allocate(size)
      try {
        const result = encode
          ? Module._ZSTD_compress_usingDict(context, output, size, source, input.length, dict, dictionary.length, level)
          : Module._ZSTD_decompress_usingDict(context, output, size, source, input.length, dict, dictionary.length)
        if (!Module._ZSTD_isError(result)) {
          // WASM 内存扩展可能替换 ArrayBuffer，调用后取新视图并复制实际写入的字节。
          return Buffer.from(Module.HEAPU8.subarray(output, output + result))
        }
        const errno = -(result | 0)
        if (encode || errno !== 70 || size >= limit) throw codecError(errno)
        size = Math.min(limit, size * 2)
      } finally {
        Module._free(output)
      }
    }
  } finally {
    if (dict) Module._free(dict)
    if (source) Module._free(source)
    if (encode) Module._ZSTD_freeCCtx(context)
    else Module._ZSTD_freeDCtx(context)
  }
}

export function compressWithDictionary(input, dictionary, level = 3) {
  return transform(input, dictionary, true, level)
}

export function decompressWithDictionary(frame, dictionary) {
  return transform(frame, dictionary, false)
}
