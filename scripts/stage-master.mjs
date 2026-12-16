// Prepare a local, immutable-by-convention build. Never edit the active profile or start Serve here.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const sha = git('rev-parse', '--verify', 'refs/heads/master^{commit}')
if (git('rev-parse', 'HEAD') !== sha || git('status', '--porcelain')) {
  throw new Error('Check out clean master before staging')
}
if (git('rev-parse', '--verify', 'refs/remotes/origin/master') !== sha) {
  throw new Error('Local master and origin/master differ; fetch and verify the release first')
}
const local = readFileSync(join(root, 'remote.local.json'))
const base = join(homedir(), 'Library', 'Application Support', 'DSH Remote', 'releases')
const destination = join(base, sha)
if (existsSync(destination)) throw new Error('Release already exists: ' + destination)
process.umask(0o077)
const parent = realpathSync(tmpdir())
const build = mkdtempSync(join(parent, 'dsh-remote-build-'))
try {
  const archive = execFileSync('git', ['archive', '--format=tar', sha], { cwd: root, maxBuffer: 16 * 1024 * 1024 })
  execFileSync('tar', ['-xf', '-'], { cwd: build, input: archive })
  const npm = (...args) => execFileSync('npm', args, { cwd: build, stdio: 'inherit' })
  npm('ci', '--ignore-scripts', '--no-fund', '--no-audit')
  npm('run', 'typecheck')
  npm('test')
  writeFileSync(join(build, 'remote.local.json'), local, { flag: 'wx', mode: 0o600 })
  npm('run', 'build:local')
  const manifest = JSON.parse(readFileSync(join(build, 'package.json'), 'utf8'))
  const patch = JSON.parse(readFileSync(join(build, manifest.dsh.bundle.patch), 'utf8'))
  if (!patch.some(row => row.insert?.some(entry => entry.name === manifest.name && entry.config?.nodeID))) {
    throw new Error('Missing private Serve target')
  }
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const stage = mkdtempSync(join(base, '.staging-'))
  for (const f of ['package.json', 'README.md', 'lib', 'locale', 'icon.svg', 'scripts/设置 Bark.command',
    'vendor/LICENSE.deepseek', 'vendor/LICENSE.qrcode-react', 'vendor/LICENSE.qrcodegen']) {
    cpSync(join(build, f), join(stage, f), { recursive: true, force: false, errorOnExist: true })
  }
  writeFileSync(join(stage, 'REVISION'), sha + '\n', { flag: 'wx' })
  renameSync(stage, destination)
  console.log('Staged only (not installed):', destination)
} finally {
  if (dirname(build) === parent && basename(build).startsWith('dsh-remote-build-') && realpathSync(build) === resolve(build)) {
    rmSync(build, { recursive: true })
  }
}
