import path from 'path-browserify'
import { fileSystem, rawPath } from './files'
import { alternateCall, fileNames, operationTarget } from './host-sync'
import { isVolumeSocket } from './memory-volume'
import { viewDescriptors } from './file-views'

const pairs = new Set(['rename', 'link', 'copyFile', 'cp'])
const extra = ['watch', 'watchFile', 'unwatchFile', 'openAsBlob', 'createReadStream', 'createWriteStream']

export function diskVolumes(request, { fileMount, fileMounts = [], synchronousDatabases = [] }) {
  const volumes = []
  const viewDescriptor = viewDescriptors()
  for (const point of fileMount ? [fileMount, ...fileMounts] : fileMounts) {
    const call = point === fileMount
      ? (method, args) => request(method, args)
      : (method, args) => request('mount', [point, method, args])
    call.beforeFile = () => request.beforeFile?.()
    call.mountDescriptors = new Set()
    call.viewDescriptor = viewDescriptor
    const databases = new Set(synchronousDatabases.filter(file => file.startsWith(point + '/')))
    volumes.push({ point, call, fs: fileSystem(call, point, true), databases })
  }
  if (volumes.length) {
    request.volume = path => volumes.find(({ point }) => path === point || path.startsWith(point + '/'))
    request.fileViews = {
      attach(name, file) {
        const volume = request.volume(name)
        return volume?.call.fileViews.attach(name.slice(volume.point.length), file)
      },
    }
  }
  return volumes
}

// 只在选中的路径转发到已有的文件端口。其余路径仍是同步内存卷，宿主继续逐段校验路径和权限。
export function mountDirectory(fs, volume, resources) {
  const { fs: disk, point, call: { mountDescriptors: descriptors }, databases } = volume
  const local = new Set()
  if (databases.size) {
    // 仅在数据库真正打开后才建立同步视图。SQLite 的提交走磁盘版本检查和原子替换。
    const mkdir = fs.mkdirSync
    const write = fs.writeFileSync
    volume.reflect = (file, bytes) => {
      if (!databases.has(file)) return
      mkdir(path.dirname(file), { recursive: true })
      write(file, bytes, { mode: 0o600 })
      for (const suffix of ['', '-wal', '-journal', '-shm']) local.add(file + suffix)
    }
  }
  const inside = file => file === point || file.startsWith(point + '/')
  fs.mkdirSync(point, { recursive: true })
  if (fs.realpathSync(point) !== point || fs.readdirSync(point).length || [...resources.keys()].some(inside)) {
    throw Object.assign(new Error('Mount directory is not empty: ' + point), { code: 'ENOTEMPTY' })
  }
  function location(file) {
    if (typeof file !== 'string' && !(file instanceof URL) && !(file instanceof Uint8Array)) return
    const name = rawPath(file)
    if (!name) return
    const full = path.resolve(process.cwd(), name)
    if (inside(full)) return name.endsWith('/') && full !== point ? full + '/' : full
  }
  function route(name, args, direct = false) {
    const index = name === 'symlink' ? 1 : 0
    const file = args[index]
    if (typeof file === 'number') return descriptors.has(file)
    if (file && typeof file === 'object' && descriptors.has(file.fd)) return true
    const from = location(file)
    if (direct && local.has(from)) return false
    if (pairs.has(name)) {
      const to = location(args[1])
      if (!!from !== !!to) throw Object.assign(new Error('Cross-device link'), { code: 'EXDEV', syscall: name })
      if (to) args[1] = to
    }
    if (!from || isVolumeSocket(fs, from)) return false
    args[index] = from
    return true
  }
  function install(local, remote, key, name, sync) {
    const original = local[key]
    const target = remote[key]
    if (typeof original !== 'function' || typeof target !== 'function') return
    const wrapper = new Proxy(original, {
      apply(fn, self, args) {
        let mounted
        try {
          mounted = route(name, args, sync)
        } catch (error) {
          if (local === fs.promises) return Promise.reject(error)
          if (sync || typeof args.at(-1) !== 'function') throw error
          return queueMicrotask(() => args.at(-1)(error))
        }
        return mounted ? Reflect.apply(target, remote, args) : Reflect.apply(fn, self, args)
      },
    })
    // 由入口转换过的同步调用有等待点。动态代码直接调用时仍由磁盘版本报告无法同步执行。
    if (sync) alternateCall(wrapper, (...args) => route(name, args)
      ? operationTarget(target)(...args) : operationTarget(original)(...args))
    local[key] = wrapper
  }
  for (const key of fileNames) {
    const name = key.slice(0, -4)
    if (name === 'glob') continue
    install(fs.promises, disk.promises, name, name, false)
    install(fs, disk, name, name, false)
    install(fs, disk, key, name, true)
  }
  for (const name of extra) {
    if (name === 'watch') install(fs.promises, disk.promises, name, name, false)
    install(fs, disk, name, name, false)
  }
  fs.realpath.native = fs.realpath
  fs.realpathSync.native = fs.realpathSync
}
