const active = new Set()

export class ResourceReference {
  #name
  #active = false
  #referenced = true
  constructor(name) {
    this.#name = name
  }
  start() {
    this.#active = true
    if (this.#referenced) active.add(this)
  }
  stop() {
    this.#active = false
    if (active.delete(this) && !active.size) ResourceReference.onIdle?.()
  }
  ref() {
    this.#referenced = true
    if (this.#active) active.add(this)
  }
  unref() {
    this.#referenced = false
    if (active.delete(this) && !active.size) ResourceReference.onIdle?.()
  }
  static names() {
    return Array.from(active, item => item.#name)
  }
}
