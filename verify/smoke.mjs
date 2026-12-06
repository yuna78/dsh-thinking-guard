#!/usr/bin/env node
/**
 * Zero-dependency smoke test for the published bundle contract.
 *
 * Runs on `prepublishOnly` and in CI: verifies the manifest, that every file the
 * npm package promises actually exists, the plain-JS syntax of the host half, the
 * cordis patch, the locale dictionaries, the icon limits the host enforces, and
 * that nothing local (absolute paths, tokens, session ids) ships in the tarball.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const checks = []

const check = async (label, fn) => {
  try {
    const detail = await fn()
    checks.push(`  ok   ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  } catch (error) {
    failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const readJson = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'))
const manifest = readJson('package.json')

await check('package name is publishable', () => {
  if (manifest.private === true) throw new Error('package.json must not be private')
  if (!/^dsh-plugin-/.test(manifest.name)) throw new Error('name must start with dsh-plugin-')
  return manifest.name
})

await check('version is semver', () => {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) throw new Error(manifest.version)
  return manifest.version
})

await check('dsh.bundle.patch is declared and present', () => {
  const patch = manifest.dsh?.bundle?.patch
  if (typeof patch !== 'string' || patch === '') throw new Error('dsh.bundle.patch missing')
  statSync(join(root, patch))
  return patch
})

await check('cordis patch registers this package name', () => {
  const patch = readFileSync(join(root, manifest.dsh.bundle.patch), 'utf8')
  if (!/- insert:/.test(patch)) throw new Error('patch has no insert: section')
  if (!patch.includes(`name: ${manifest.name}`)) throw new Error(`patch does not reference ${manifest.name}`)
  return 'insert row references package name'
})

await check('compatibility range carries a prerelease comparator', () => {
  const range = manifest.engines?.dsh
  if (typeof range !== 'string') throw new Error('engines.dsh missing')
  if (!/-rc\./.test(range)) throw new Error(`engines.dsh has no prerelease comparator: ${range}`)
  const peer = manifest.peerDependencies?.['@deepseek-ai/dsh']
  if (peer !== undefined && peer !== range) throw new Error('peer range differs from engines.dsh')
  return range
})

await check('package.json is exported for host metadata readers', () => {
  if (manifest.exports?.['./package.json'] !== './package.json') {
    throw new Error('add "./package.json": "./package.json" to exports')
  }
})

await check('icon is declared, in files, and within host limits', () => {
  const icon = manifest.icon
  if (typeof icon !== 'string') throw new Error('icon missing')
  if (!/\.(svg|png|jpe?g|webp)$/i.test(icon)) throw new Error(`unsupported icon type: ${icon}`)
  const bytes = statSync(join(root, icon)).size
  if (bytes > 256 * 1024) throw new Error(`icon is ${bytes} bytes, host limit is 256KiB`)
  const inFiles = (manifest.files ?? []).some((entry) => entry === icon || (entry.endsWith('/') && icon.startsWith(entry)))
  if (!inFiles) throw new Error(`${icon} is not in the files whitelist`)
  return `${icon}, ${(bytes / 1024).toFixed(1)}KiB`
})

await check('search keywords are present', () => {
  const words = manifest.keywords ?? []
  for (const required of ['dsh', 'dsh-plugin', 'deepseek-harness']) {
    if (!words.includes(required)) throw new Error(`keywords is missing ${required}`)
  }
  return `${words.length} keywords`
})

await check('every files whitelist entry resolves', () => {
  const missing = []
  for (const entry of manifest.files ?? []) {
    const base = entry.replace(/\/$/, '')
    if (base.includes('*')) {
      if (!existsSync(join(root, dirname(base)))) missing.push(entry)
      continue
    }
    if (!existsSync(join(root, base))) missing.push(entry)
  }
  if (missing.length > 0) throw new Error(`missing: ${missing.join(', ')}`)
  return `${manifest.files.length} entries`
})

await check('host half is syntactically valid ESM', () => {
  execFileSync(process.execPath, ['--check', join(root, manifest.main ?? 'index.js')], { stdio: 'pipe' })
  const libs = ['lib/guard.js', 'lib/lead-wrapper.js', 'lib/tool-markup.js']
  for (const file of libs) {
    if (existsSync(join(root, file))) execFileSync(process.execPath, ['--check', join(root, file)], { stdio: 'pipe' })
  }
  return `${libs.filter((f) => existsSync(join(root, f))).length} lib modules`
})

await check('entry point exports name and apply', async () => {
  const mod = await import(join(root, manifest.main ?? 'index.js'))
  if (typeof mod.name !== 'string' || mod.name === '') throw new Error('missing exported name')
  if (typeof mod.apply !== 'function') throw new Error('missing exported apply')
  // Cordis plugins export a short identity; the package keeps the dsh-plugin- prefix.
  const bare = (value) => value.replace(/^dsh-plugin-/, '').replace(/^dsh-/, '')
  if (bare(mod.name) !== bare(manifest.name)) {
    throw new Error(`exported name ${mod.name} does not match package ${manifest.name}`)
  }
  return `${mod.name}.apply`
})

await check('locale dictionaries are valid', () => {
  const files = ['locale/zh.json', 'locale/en.json'].filter((f) => existsSync(join(root, f)))
  for (const file of files) {
    const dict = readJson(file)
    if (typeof dict?.meta?.title !== 'string' || dict.meta.title === '') throw new Error(`${file} has no meta.title`)
    if (typeof dict?.meta?.description !== 'string' || dict.meta.description.length < 20) {
      throw new Error(`${file} has no usable meta.description`)
    }
  }
  return files.join(', ')
})

await check('shipped text carries no local path, token, or session id', () => {
  const shipped = [
    'README.md',
    'README.en.md',
    'CHANGELOG.md',
    'cordis.patch.yml',
    'index.js',
    'lib/guard.js',
    'lib/lead-wrapper.js',
    'lib/tool-markup.js',
    'locale/zh.json',
    'locale/en.json',
  ].filter((file) => existsSync(join(root, file)))
  const patterns = [
    [/\/Users\/[A-Za-z0-9._-]+/, 'absolute home path'],
    [/\/(?:home|root)\/[A-Za-z0-9._-]+/, 'absolute home path'],
    [/gh[pousr]_[A-Za-z0-9]{16,}/, 'GitHub token'],
    [/npm_[A-Za-z0-9]{20,}/, 'npm token'],
    [/session-[0-9a-f]{8}/, 'local session id'],
    [/sk-[A-Za-z0-9]{16,}/, 'API key'],
  ]
  const hits = []
  for (const file of shipped) {
    const text = readFileSync(join(root, file), 'utf8')
    for (const [pattern, label] of patterns) {
      if (pattern.test(text)) hits.push(`${file}: ${label}`)
    }
  }
  if (hits.length > 0) throw new Error(hits.join('; '))
  return `${shipped.length} files clean`
})

await check('READMEs document install and configuration', () => {
  for (const file of ['README.md', 'README.en.md']) {
    const text = readFileSync(join(root, file), 'utf8')
    if (!/toolMarkup/.test(text)) throw new Error(`${file} does not document toolMarkup`)
    if (!/(安装|Install|plugin add|Plugins)/.test(text)) throw new Error(`${file} has no install section`)
  }
  return 'zh + en'
})

const failed = failures.length > 0
const report = [
  `dsh-thinking-guard smoke · ${manifest.name}@${manifest.version}`,
  ...checks,
  ...failures.map((line) => `  FAIL ${line}`),
  failed ? `\n${failures.length} check(s) failed` : `\nall ${checks.length} checks passed`,
].join('\n')
console[failed ? 'error' : 'log'](report)
process.exit(failed ? 1 : 0)
