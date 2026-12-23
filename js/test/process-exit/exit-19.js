process.on('exit', code => {
  process.exitCode = code + 7
})
process.exitCode = '12'
process.exit()
