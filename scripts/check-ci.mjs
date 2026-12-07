import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { writeChecksums } from './checksums.mjs'

const require = createRequire(import.meta.url)
const workflow = load(await readFile(new URL('../.github/workflows/build.yml', import.meta.url), 'utf8'))
const packaging = load(await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8'))
const { validateSchema } = require('app-builder-lib/out/util/config/schemaValidator.js')
validateSchema(require('app-builder-lib/scheme.json'), packaging, { name: 'electron-builder' })
assert.deepEqual(workflow.on.pull_request.branches, ['main'])
assert.deepEqual(workflow.on.push.branches, ['main'])
assert.deepEqual(workflow.on.push.tags, ['v*'])
assert.equal(workflow.permissions.contents, 'read')
assert.equal(workflow.jobs.release.permissions.contents, 'write')
assert.equal(workflow.jobs.package.needs, 'verify')
assert.equal(workflow.jobs.release.needs, 'package')
assert(workflow.jobs.package.if.includes("!= 'pull_request'"))
assert(workflow.jobs.release.if.includes("refs/tags/v"))
assert.deepEqual(workflow.jobs.package.strategy.matrix.include.map(row => `${row.platform}-${row.arch}`).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'])
assert.notEqual(packaging.nsis.artifactName, packaging.portable.artifactName)
const linuxPackage = workflow.jobs.package.steps.find(step => step.name === 'Package Linux with repository metadata')
assert(linuxPackage.run.includes('-c.extraMetadata.homepage='), 'deb requires a project homepage')
assert(linuxPackage.run.includes('-c.linux.maintainer='), 'deb requires explicit maintainer metadata')
assert.equal(linuxPackage.if, "matrix.platform == 'linux'")
if (process.env.GITHUB_REF?.startsWith('refs/tags/v')) {
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(process.env.GITHUB_REF, `refs/tags/v${metadata.version}`, 'Release tag must match package.json version')
}
assert.equal(workflow.jobs.release.steps.find(step => step.uses?.startsWith('actions/download-artifact')).with['merge-multiple'], false)
assert.equal(workflow.jobs.release.steps.find(step => step.uses?.startsWith('softprops/action-gh-release')).with.draft, true)

const temporary = await mkdtemp(join(tmpdir(), 'wstun-checksums-test-'))
try {
  await assert.rejects(writeChecksums(temporary), /No installers/)
  const first = join(temporary, 'mac'); const second = join(temporary, 'win')
  await mkdir(first); await mkdir(second)
  await writeFile(join(first, 'Wstun UI-arm64.zip'), 'synthetic zip')
  await writeFile(join(second, 'Wstun UI-x64-setup.exe'), 'synthetic exe')
  await writeFile(join(second, 'SHA256SUMS'), 'old manifest must not be aggregated')
  const lines = await writeChecksums(temporary, true)
  assert.equal(lines.length, 2)
  assert.equal(lines[0], `${createHash('sha256').update('synthetic zip').digest('hex')}  Wstun UI-arm64.zip`)
  const before = await readFile(join(temporary, 'SHA256SUMS'), 'utf8')
  await writeChecksums(temporary, true)
  assert.equal(await readFile(join(temporary, 'SHA256SUMS'), 'utf8'), before)
  await writeFile(join(second, 'Wstun UI-arm64.zip'), 'collision')
  await assert.rejects(writeChecksums(temporary, true), /collide/)
} finally { await rm(temporary, { recursive: true, force: true }) }
console.log('CI YAML, builder schema, matrix, Windows names and checksum aggregation: passed')
