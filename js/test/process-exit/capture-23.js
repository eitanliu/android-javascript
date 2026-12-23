let observed = false
process.on('uncaughtExceptionMonitor', (error, origin) => {
  observed = error.message === 'failure' && origin === 'uncaughtException'
})
process.setUncaughtExceptionCaptureCallback(error => {
  process.setUncaughtExceptionCaptureCallback(null)
  if (observed && error.message === 'failure') process.exit(23)
  process.exit(1)
})
setTimeout(() => {
  throw Error('failure')
}, 5)
new Promise(() => {})
