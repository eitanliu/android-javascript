try {
  process.exit(5)
} catch {
  globalThis.host?.unexpected().catch(() => {})
  process.exitCode = 1
}
