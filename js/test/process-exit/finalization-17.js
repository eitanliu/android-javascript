globalThis.resource = { code: 17 }
const dropped = { code: 3 }
process.finalization.register(resource, (value, event) => {
  if (event === 'exit') process.exitCode = value.code
})
process.finalization.register(dropped, value => {
  process.exitCode = value.code
})
process.finalization.unregister(dropped)
process.exit(1)
