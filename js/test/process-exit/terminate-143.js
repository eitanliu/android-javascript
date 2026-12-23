process.on('exit', () => { process.exitCode = 1 })
process.kill(process.pid, 'SIGTERM')
