// 只传递当前会话已授权的存储条目。长度为大端字节数，键和值按小端 UTF-16 码元写入，保留孤立代理。
function changesBuffer(changes) {
  let length = 0
  for (const [key, value] of changes) length += 8 + 2 * (key.length + (value?.length ?? 0))
  const data = new DataView(new ArrayBuffer(length))
  let offset = 0
  function text(value) {
    for (let index = 0; index < value.length; index++) {
      data.setUint16(offset, value.charCodeAt(index), true)
      offset += 2
    }
  }
  for (const [key, value] of changes) {
    data.setInt32(offset, key.length * 2)
    data.setInt32(offset + 4, value == null ? -1 : value.length * 2)
    offset += 8
    text(key)
    if (value != null) text(value)
  }
  return data.buffer
}

function snapshot(buffer) {
  const values = new Map()
  let used = 0
  if (buffer) {
    const data = new DataView(buffer)
    let offset = 0
    function text(length) {
      const limit = offset + length
      let result = ''
      // 分段构造字符串，避免大条目超过引擎单次函数调用的参数容量。
      const chars = new Uint16Array(Math.min(length / 2, 8192))
      while (offset < limit) {
        const count = Math.min(chars.length, (limit - offset) / 2)
        for (let index = 0; index < count; index++, offset += 2) chars[index] = data.getUint16(offset, true)
        result += String.fromCharCode(...chars.subarray(0, count))
      }
      return result
    }
    while (offset < data.byteLength) {
      const keyLength = data.getInt32(offset)
      const valueLength = data.getInt32(offset + 4)
      offset += 8
      if (keyLength < 0 || valueLength < 0 || (keyLength | valueLength) & 1 ||
          offset + keyLength + valueLength > data.byteLength) throw Error('Invalid localStorage record')
      values.set(text(keyLength), text(valueLength))
      used += keyLength + valueLength
    }
  }
  return { values, used }
}

// 同步调用只读写当前求值的视图。跨会话只合并实际改动的键，覆盖时先释放缩短的数据再增加新值。
export function storageFile(request) {
  const state = { values: new Map(), used: 0 }
  let original = { values: new Map(), used: 0 }
  const changed = new Set()
  let cleared = false
  let pending
  state.update = name => {
    if (name === undefined) {
      cleared = true
      changed.clear()
    } else changed.add(name)
  }
  // 等待端口时定时器和消息回调仍可修改存储。仅重放这段时间触及的键，clear 后的视图直接保留。
  function merge(next) {
    original = next
    if (cleared) return
    const values = new Map(next.values)
    let used = next.used
    for (const key of changed) {
      const previous = values.get(key)
      const value = state.values.get(key)
      if (previous === value) continue
      if (previous !== undefined) used -= 2 * (key.length + previous.length)
      if (value === undefined) values.delete(key)
      else {
        values.set(key, value)
        used += 2 * (key.length + value.length)
      }
    }
    state.values = values
    state.used = used
    state.ordered = undefined
  }
  async function flush() {
    if (pending) await pending
    if (!cleared && !changed.size) return
    const before = []
    const after = []
    for (const key of changed) {
      const previous = cleared ? undefined : original.values.get(key)
      const value = state.values.get(key)
      if (value === previous) continue
      if (value === undefined || previous !== undefined && value.length <= previous.length) before.push([key, value])
      else after.push([key, value])
    }
    const clear = cleared
    if (!clear && !before.length && !after.length) {
      changed.clear()
      return
    }
    const buffers = before.length || after.length ? [changesBuffer(before.concat(after))] : undefined
    const submitted = { values: new Map(state.values), used: state.used }
    cleared = false
    changed.clear()
    try {
      pending = request('localStorage', ['commit', clear], buffers).promise
      await pending
      original = submitted
    } catch (error) {
      // 回滚失败的批次，保留提交请求发出后新到的回调写入。
      merge(original)
      throw error
    } finally {
      pending = undefined
    }
  }
  async function refresh() {
    if (pending || changed.size || cleared) await flush()
    const result = await request('localStorage', ['load']).promise
    merge(snapshot(result.buffers?.[0]))
  }
  return { state, refresh, flush }
}
