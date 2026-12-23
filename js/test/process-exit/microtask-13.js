process.on('uncaughtException', (error, origin) => {
  process.exit(error.message === 'task' && origin === 'uncaughtException' ? 13 : 2)
})
queueMicrotask(() => {
  throw Error('task')
})
new Promise(() => {})
