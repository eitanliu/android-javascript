// 同步批次从调用方迭代器即时拉取，额外预读需要等当前微任务队列排空。
export const syncBatchReaders = new WeakSet()

// 读队列使用同一个公开数组。已消费的位置清空后可供 unshift 复用，取完全部内容时保留数组身份。
export class ReadableQueue {
  chunks = []
  #start = 0

  get length() {
    return this.chunks.length - this.#start
  }
  push(value) {
    this.chunks.push(value)
  }
  unshift(value) {
    if (this.#start) this.chunks[--this.#start] = value
    else this.chunks.unshift(value)
  }
  first() {
    return this.chunks[this.#start]
  }
  clear() {
    this.chunks.length = 0
    this.#start = 0
  }
  shift() {
    const value = this.first()
    this.chunks[this.#start++] = null
    if (!this.length) this.clear()
    else if (this.#start > 1024) {
      this.chunks.splice(0, this.#start)
      this.#start = 0
    }
    return value
  }
  *[Symbol.iterator]() {
    for (let i = this.#start; i < this.chunks.length; i++) yield this.chunks[i]
  }
  join(separator) {
    return this.chunks.slice(this.#start).join(separator)
  }
  concat(size) {
    return Buffer.concat(this.chunks.slice(this.#start), size)
  }
  consume(size, decoder) {
    const head = this.first()
    if (size === head.length) return this.shift()
    if (size < head.length) {
      this.chunks[this.#start] = head.slice(size)
      return head.slice(0, size)
    }
    const parts = []
    let left = size
    while (left > 0) {
      const chunk = this.first()
      if (left < chunk.length) {
        parts.push(chunk.slice(0, left))
        this.chunks[this.#start] = chunk.slice(left)
        break
      }
      parts.push(this.shift())
      left -= chunk.length
    }
    return decoder ? parts.join('') : Buffer.concat(parts, size)
  }
}
