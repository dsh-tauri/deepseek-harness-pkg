import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.env.DSH_PERMISSION_FIXTURE_ROOT
if (!root) throw new Error('Set DSH_PERMISSION_FIXTURE_ROOT to an isolated fixture directory')

const packages = [
  ['0.2.2-rc.5', 'dsh-session', '5129d653831dade9f21663fc18cd416e92e37ea47fd04cde81ee2066de8fddb3'],
  ['0.2.2-rc.5', 'dsh-api-session-controller', 'c711f0666aa20e3121d238088b503f5bf589832d2c457005aee860494986a8ab'],
  ['0.2.3-alpha.3', 'dsh-session', '945c504e546ae0320c4c09663f191c8db83943281bbd59979d4ee04b62e6863d'],
  ['0.2.3-alpha.3', 'dsh-api-session-controller', '46667f7ff457987adbab47f74099bf5134779f94627b3536774f4ac1107401fe'],
]

for (const [version, name, expectedHash] of packages) {
  const url = `https://registry.npmjs.org/@deepseek-ai/${name}/-/${name}-${version}.tgz`
  let archive
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
      archive = Buffer.from(await response.arrayBuffer())
      break
    } catch (error) {
      if (attempt === 3) throw error
    }
  }
  const hash = createHash('sha256').update(archive).digest('hex')
  if (hash !== expectedHash) throw new Error(`${name}@${version}: archive SHA-256 mismatch`)
  const directory = resolve(root, version, name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'upstream.tgz'), archive)
  const extracted = spawnSync('tar', ['-xzf', 'upstream.tgz'], { cwd: directory, stdio: 'inherit' })
  if (extracted.error) throw extracted.error
  if (extracted.status !== 0) throw new Error(`${name}@${version}: tar exited ${extracted.status}`)
  console.log(`Prepared @deepseek-ai/${name}@${version} (${hash})`)
}
