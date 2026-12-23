globalThis.resource = { code: 30 }
let result = 0
process.finalization.registerBeforeExit(resource, (value, event) => {
  if (event === 'beforeExit') result += value.code
})
process.emit('beforeExit', 0)
process.emit('beforeExit', 0)
process.exit(result + 1)
