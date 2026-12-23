require('node:util').setTraceSigInt(true)
setTimeout(() => process.exit(1), 500)
process.kill(process.pid, 'SIGINT')
