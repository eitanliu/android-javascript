import { BlockList, blockListRules, cloneAddress } from './addresses'

// 地址表和规则的身份取自创建它们的会话。不同包装保留同一份规则，不持有用户添加的属性。
const identities = new WeakMap()
let owner
let next = 0

export function setAddressOwner(id) {
  owner = id
}

export function addressId(value) {
  let id = identities.get(value)
  if (!id) {
    id = owner + ':' + ++next
    identities.set(value, id)
  }
  return id
}

// 每条父子通道只跟踪已交付的列表。规则自身不可变，插入只发生在首部。
// 消息边界传递增删，保留对端尚未发布的其它规则，不承诺两端同时修改同一规则时的先后顺序。
export class WorkerAddresses {
  #lists = new Map()

  write(packet, lists) {
    for (const [id, list] of lists) {
      if (!this.#lists.has(id)) this.#lists.set(id, { list: cloneAddress(list) })
    }
    for (const [id, state] of this.#lists) {
      const previous = state.known
      const current = new Set()
      const added = []
      for (const rule of blockListRules(state.list)) {
        const key = addressId(rule)
        current.add(key)
        if (!previous?.has(key)) {
          added.push([key, rule.order, rule.family, String(rule.start), String(rule.end), rule.label])
        }
      }
      const removed = previous ? Array.from(previous).filter(key => !current.has(key)) : []
      if (!previous || added.length || removed.length) {
        ;(packet.addresses ??= []).push([id, removed, added])
      }
      state.known = current
    }
  }

  read(packet) {
    for (const [id, removed, added] of packet.addresses ?? []) {
      let state = this.#lists.get(id)
      if (!state) {
        state = { list: new BlockList(), known: new Set() }
        identities.set(blockListRules(state.list), id)
        this.#lists.set(id, state)
      }
      const rules = blockListRules(state.list)
      for (const key of removed) state.known.delete(key)
      const fresh = added.map(([key, order, family, start, end, label]) => {
        const rule = { order, family, start: BigInt(start), end: BigInt(end), label }
        identities.set(rule, key)
        state.known.add(key)
        return rule
      })
      const deleted = new Set(removed)
      const replaced = new Set(fresh.filter(rule => !rule.order).map(rule => rule.start))
      for (const rule of rules) {
        if (deleted.has(addressId(rule)) || (!rule.order && replaced.has(rule.start))) continue
        fresh.push(rule)
      }
      rules.length = 0
      for (const rule of fresh) rules.push(rule)
    }
  }

  clone(id) {
    return cloneAddress(this.#lists.get(id).list)
  }

  clear() {
    this.#lists.clear()
  }
}
