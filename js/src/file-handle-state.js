import { constructorNames } from './properties'

const handles = new WeakMap()
const operations = {
  read: ['read', 4], readv: ['readv', 2], write: ['write', 4], writev: ['writev', 2],
  readFile: ['readFile', 1], writeFile: ['writeFile', 2], appendFile: ['writeFile', 2],
  stat: ['fstat', 1], sync: ['fsync', 0], datasync: ['fdatasync', 0], truncate: ['ftruncate', 0],
  chmod: ['fchmod', 1], chown: ['fchown', 2], utimes: ['futimes', 2],
}

export function handleClosing(handle) {
  return !!handles.get(handle)?.closing
}

// 只接受当前会话登记的真实 FileHandle，不能从任意对象的同名属性取得描述符。
export function handleDescriptor(handle) {
  return handles.get(handle)?.fd
}

function finished(state) {
  if (--state.pending === 0 && state.closing) state.release(state)
}

// 调用者交付的句柄在流存续期间也算一次占用，即使当下没有正在读取的块。
export function retainHandle(handle) {
  const state = handles.get(handle)
  if (!state) return
  state.pending++
  return () => {
    finished(state)
    return state.closing?.promise
  }
}

// close 事件同步发出。有在途操作时保留描述符，最后一个操作结束后再交还给所属卷或宿主。
export function installHandleState(FileHandle, closeDescriptor) {
  constructorNames({ FileHandle })
  const descriptor = Object.getOwnPropertyDescriptor({
    get fd() {
      return handles.get(this).fd
    },
  }, 'fd')
  Object.defineProperty(FileHandle.prototype, 'fd', { ...descriptor, enumerable: false })
  function release(state) {
    const fd = state.fd
    state.fd = -1
    try {
      closeDescriptor(fd).then(state.closing.resolve, state.closing.reject)
    } catch (error) {
      state.closing.reject(error)
    }
  }
  async function invoke(handle, method, syscall, args) {
    const state = handles.get(handle)
    if (state.fd === -1) throw Object.assign(new Error('file closed'), { code: 'EBADF', syscall })
    state.pending++
    try {
      return await Reflect.apply(method, handle, args)
    } finally {
      finished(state)
    }
  }
  for (const [name, [syscall, length]] of Object.entries(operations)) {
    const method = FileHandle.prototype[name]
    const wrapped = {
      [name](...args) {
        return invoke(this, method, syscall, args)
      },
    }[name]
    Object.defineProperty(wrapped, 'length', { value: length })
    Object.defineProperty(FileHandle.prototype, name, { value: wrapped, configurable: true, writable: true })
  }
  return (handle, fd) => {
    const state = { fd, pending: 0, release }
    handles.set(handle, state)
    handle.close = {
      close() {
        if (state.fd === -1) return Promise.resolve()
        if (state.closing) return state.closing.promise
        state.closing = Promise.withResolvers()
        if (!state.pending) release(state)
        handle.emit('close')
        return state.closing.promise
      },
    }.close
  }
}
