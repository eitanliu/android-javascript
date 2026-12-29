const semver = require('semver')

// 先放置直接依赖，再按 Node 的查找顺序复用上层包。冲突的版本留在发起依赖的包下面。
exports.resolve = async function resolve({ dependencies, locked }, metadata, installed) {
  const modules = new Map()
  const pending = Object.entries(dependencies).map(([name, range]) => ['', name, range])
  const manifests = new Map()

  async function select(name, range, path) {
    const pinned = locked[path] ?? locked['node_modules/' + name]
    const useLock = pinned?.integrity && semver.satisfies(pinned.version, range)
    const parent = path.lastIndexOf('/node_modules/')
    // 父包要整体替换时，不能复用即将被移走的嵌套依赖。
    if (installed && (parent < 0 || modules.get(path.slice(0, parent))?.reuse)) {
      const local = await installed(path, name)
      if (local && (useLock ? local.version === pinned.version : semver.satisfies(local.version, range))) {
        return { ...(useLock ? pinned : local), reuse: true }
      }
    }
    if (useLock) return { ...pinned, reuse: false }
    if (!manifests.has(name)) manifests.set(name, metadata(name))
    const { versions, tags } = await manifests.get(name)
    const version = tags[range] ?? semver.maxSatisfying(Object.keys(versions), range)
    if (!version || !versions[version]) throw Error('No npm version for ' + name + '@' + range)
    return versions[version]
  }

  async function plan([parent, name, range]) {
    if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) throw Error('Invalid npm package name')
    let target
    for (let base = parent; ; base = base.split('node_modules/').slice(0, -1).join('node_modules/')) {
      const path = base + 'node_modules/' + name
      const existing = modules.get(path)
      if (existing) {
        if (semver.satisfies(existing.version, range)) return
        break
      }
      target = path
      if (!base) break
    }
    if (!target) throw Error('Conflicting npm dependency ' + name)
    const pkg = await select(name, range, target)
    return { parent, name, target, pkg }
  }

  function append({ parent, name, target, pkg }) {
    modules.set(target, { name, version: pkg.version, integrity: pkg.integrity, ...(installed && pkg.reuse ? { reuse: true } : {}) })
    for (const [child, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (!Object.hasOwn(pkg.optionalDependencies ?? {}, child)) pending.push([target + '/', child, spec])
    }
    for (const [peer, spec] of Object.entries(pkg.peerDependencies ?? {})) {
      if (!pkg.peerDependenciesMeta?.[peer]?.optional && !Object.hasOwn(pkg.dependencies ?? {}, peer)) {
        pending.push([parent, peer, spec])
      }
    }
  }

  // 不同包名可并行查元数据。遇到同名依赖先提交已有结果，保持提升、去重及嵌套版本的查找顺序。
  for (let offset = 0; offset < pending.length;) {
    const names = new Set()
    const batch = []
    while (offset + batch.length < pending.length && batch.length < 6) {
      const item = pending[offset + batch.length]
      if (names.has(item[1])) break
      names.add(item[1])
      batch.push(item)
      if (installed) break
    }
    for (const item of await Promise.all(batch.map(plan))) {
      if (item) append(item)
    }
    offset += batch.length
  }
  return Object.fromEntries(modules)
}
