import { readFile, readdir } from 'node:fs/promises'

export async function projectFiles() {
  const modules = Object.create(null)
  const notices = []
  for (const pkg of ['ms', 'semver', 'dayjs', 'lodash-es']) {
    const root = 'node_modules/' + pkg
    const names = await readdir(root, { recursive: true })
    const license = names.find(name => /^license\b/i.test(name))
    if (!license) throw new Error('Missing test fixture license: ' + pkg)
    notices.push(pkg + '\n' + await readFile(root + '/' + license, 'utf8'))
    for (const name of names.sort()) {
      if (!/\.(c?js|mjs|json)$/.test(name)) continue
      const key = root + '/' + name.replaceAll('\\', '/')
      modules[key] = await readFile(key, 'utf8')
    }
  }
  modules['package.json'] = JSON.stringify({ type: 'module', main: './app.mjs' })
  modules['app.mjs'] = `
    import ms from 'ms'
    import semver from 'semver'
    import dayjs from 'dayjs'
    import { add, groupBy } from 'lodash-es'
    const format = (await import('dayjs/plugin/utc.js')).default
    dayjs.extend(format)
    export const time = dayjs.utc(0).add(1, 'day').format('YYYY-MM-DD')
    export const sum = add(19, 23)
    export const groups = groupBy([1, 2, 3], n => n % 2)
    export const match = semver.satisfies('2.1.0', '^2.0.0')
    export const duration = ms('2h')
  `
  return { modules, notices }
}
