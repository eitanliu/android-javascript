// 和 Node 一样保留旧常量。已废弃的名称仍能构造异常，实例的 code 为 0。
const names = [
  'IndexSizeError', null, 'HierarchyRequestError', 'WrongDocumentError', 'InvalidCharacterError',
  null, 'NoModificationAllowedError', 'NotFoundError', 'NotSupportedError', 'InUseAttributeError',
  'InvalidStateError', 'SyntaxError', 'InvalidModificationError', 'NamespaceError', 'InvalidAccessError',
  null, 'TypeMismatchError', 'SecurityError', 'NetworkError', 'AbortError', 'URLMismatchError',
  'QuotaExceededError', 'TimeoutError', 'InvalidNodeTypeError', 'DataCloneError',
]

export class DOMException extends Error {
  #name
  #message
  constructor(message = '', options = 'Error') {
    super()
    const dictionary = options !== null && typeof options === 'object'
    const name = dictionary ? options.name : options
    this.#message = `${message}`
    this.#name = `${name}`
    if (dictionary && 'cause' in options) {
      Object.defineProperty(this, 'cause', { value: options.cause, writable: true, configurable: true })
    }
  }
  get name() {
    return this.#name
  }
  get message() {
    return this.#message
  }
  get code() {
    return names.indexOf(this.#name) + 1
  }
}

for (const name of ['name', 'message', 'code']) {
  Object.defineProperty(DOMException.prototype, name, { enumerable: true })
}
for (const [name, value] of Object.entries(NODE_DOM_EXCEPTION_CODES)) {
  for (const target of [DOMException, DOMException.prototype]) {
    Object.defineProperty(target, name, { value, enumerable: true })
  }
}
