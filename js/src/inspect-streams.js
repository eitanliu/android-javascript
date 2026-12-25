import { inspect } from 'node-inspect-extracted'
import stripAnsi from 'strip-ansi'

// 系统引擎没有同步的 Promise 查询接口。按流本身的状态和背压展示 closed / ready，
// 不读取队列内容、不申请锁，也不向被观察的 Promise 添加处理器。
function settlement(stream, ready = false) {
  return {
    [inspect.custom](depth, options) {
      const style = options.stylize
      if (depth < 0) return style('[Promise]', 'special')
      const state = stream?._state
      let content
      if (!stream || state === 'errored' || ready && state === 'erroring') {
        const reason = stream
          ? inspect(stream._storedError, { ...options, depth: depth == null ? null : depth - 1 })
          : style('[TypeError]', 'special')
        content = style('<rejected>', 'special') + ' ' + reason
      } else {
        const closing = stream._closeRequest !== undefined || stream._inFlightCloseRequest !== undefined
        const done = state === 'closed' || ready && (closing || !stream._backpressure)
        content = done ? style('undefined', 'undefined') : style('<pending>', 'special')
      }
      const width = options.colors ? stripAnsi(content).length : content.length
      const indent = () => 'Promise {\n  ' + content.replaceAll('\n', '\n  ')
      if (options.compact === true) {
        if (content.includes('\n') || width + 1 > options.breakLength) return indent() + ' }'
      } else {
        // Node 对嵌套对象再计入两格缩进、两个分隔符和十格换行余量。
        const required = width + 'Promise {'.length + 2 + 2 + 10
        if (!options.compact || content.includes('\n') || required > options.breakLength) return indent() + '\n}'
      }
      return 'Promise { ' + content + ' }'
    },
  }
}

function readerInfo(reader, byob) {
  const stream = reader._ownerReadableStream
  const requests = byob ? reader._readIntoRequests : reader._readRequests
  return {
    stream,
    [byob ? 'readIntoRequests' : 'readRequests']: requests.length,
    close: settlement(stream),
  }
}

function writerInfo(writer) {
  const stream = writer._ownerWritableStream
  if (!stream) {
    throw Object.assign(new TypeError('Invalid state: Writer is not bound to a WritableStream'), {
      code: 'ERR_INVALID_STATE',
    })
  }
  return {
    stream,
    close: settlement(stream),
    ready: settlement(stream, true),
    desiredSize: writer.desiredSize,
  }
}

const pair = stream => ({ readable: stream.readable, writable: stream.writable })
const strategy = value => ({ highWaterMark: value.highWaterMark })

// 编解码流以私有字段持有转换器，实例遮蔽同名属性不应改变检查结果。
function codecFields(Type, names) {
  const accessors = names.map(name => [name, Object.getOwnPropertyDescriptor(Type.prototype, name).get])
  return stream => {
    const data = {}
    for (const [name, getter] of accessors) data[name] = getter.call(stream)
    return data
  }
}

export function installStreamInspection(types) {
  const fields = {
    ReadableStream: stream => ({
      locked: stream.locked,
      state: stream._state,
      supportsBYOB: stream._readableStreamController instanceof types.ReadableByteStreamController,
    }),
    ReadableStreamDefaultReader: reader => readerInfo(reader, false),
    ReadableStreamBYOBReader: reader => readerInfo(reader, true),
    ReadableStreamBYOBRequest: request => ({
      view: request.view,
      controller: request._associatedReadableByteStreamController,
    }),
    ReadableByteStreamController: () => ({}),
    ReadableStreamDefaultController: () => ({}),
    TransformStream: stream => ({ ...pair(stream), backpressure: stream._backpressure }),
    TransformStreamDefaultController: controller => ({ stream: controller._controlledTransformStream }),
    WritableStream: stream => ({ locked: stream.locked, state: stream._state }),
    WritableStreamDefaultWriter: writerInfo,
    WritableStreamDefaultController: controller => ({ stream: controller._controlledWritableStream }),
    ByteLengthQueuingStrategy: strategy,
    CountQueuingStrategy: strategy,
    TextEncoderStream: codecFields(types.TextEncoderStream, ['encoding', 'readable', 'writable']),
    TextDecoderStream: codecFields(types.TextDecoderStream, ['encoding', 'fatal', 'ignoreBOM', 'readable', 'writable']),
    CompressionStream: codecFields(types.CompressionStream, ['readable', 'writable']),
    DecompressionStream: codecFields(types.DecompressionStream, ['readable', 'writable']),
  }
  for (const [name, describe] of Object.entries(fields)) {
    const methods = {
      [inspect.custom](depth, options) {
        'use strict'
        if (this == null && (name === 'TextEncoderStream' || name === 'TextDecoderStream')) {
          throw Object.assign(new TypeError('Value of "this" must be of type ' + name), { code: 'ERR_INVALID_THIS' })
        }
        const data = describe(this)
        if (depth < 0) return
        const nested = { ...options, depth: options.depth == null ? null : options.depth - 1 }
        return name + ' ' + inspect(data, nested)
      },
    }
    Object.defineProperty(types[name].prototype, inspect.custom, {
      value: methods[inspect.custom], configurable: true, writable: true,
    })
  }
}
