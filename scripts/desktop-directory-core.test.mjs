import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkDesktopDirectoryCore } from './check-desktop-directory-core.mjs'

const WASM_BYTES = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), Buffer.alloc(64)])

// 与 patches/sharp.mjs 落下的形状一致：标记 + 短路分支 + wasm 加载调用，且短路块在
// 保护原生分派的 `if (!sharp)` 之外。
const patchedSharp = `// sharp
/* dsh-tauri-desktop: Electron for Linux links the system GLib */
if (!sharp && Boolean(process.versions.electron) && runtimePlatform.startsWith("linux")) {
  try {
    sharp = require("@img/sharp-wasm32/sharp.node");
  } catch (err) {
    errors.push(err);
  }
}
if (!sharp) {
  try {
    switch (runtimePlatform) {
      case "linux-x64":
        sharp = require("@img/sharp-linux-x64/sharp.node");
        break;
    }
  } catch (err) {
    errors.push(err);
  }
}
module.exports = 1
`

function wasmFiles(sharpSource = patchedSharp) {
  return {
    'node_modules/sharp/package.json': JSON.stringify({ name: 'sharp', version: '0.35.5' }),
    'node_modules/sharp/dist/sharp.cjs': sharpSource,
    'node_modules/@img/sharp-wasm32/package.json': JSON.stringify({
      name: '@img/sharp-wasm32',
      version: '0.35.5',
      exports: { './sharp.node': './index.cjs', './package': './package.json' }
    }),
    'node_modules/@img/sharp-wasm32/index.cjs': 'module.exports = require("./lib/sharp-wasm32-0.35.5.node")\n',
    'node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.js': '// sharp-wasm32 glue\nmodule.exports = {}\n',
    'node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm': WASM_BYTES,
    'node_modules/@emnapi/runtime/package.json': JSON.stringify({ name: '@emnapi/runtime', version: '1.11.3', main: 'index.js' }),
    'node_modules/@emnapi/runtime/index.js': 'module.exports = {}\n',
    'node_modules/tslib/package.json': JSON.stringify({ name: 'tslib', version: '2.8.1', main: 'tslib.js' }),
    'node_modules/tslib/tslib.js': 'module.exports = {}\n'
  }
}

function coreFiles({
  rootManifest = { name: 'deepseek-harness-pkg', version: '0.4.0-rc.1', private: true, dependencies: { '@deepseek-ai/dsh': '0.4.0-rc.1' } },
  dshManifest = { name: '@deepseek-ai/dsh', version: '0.4.0-rc.1', bin: { dsh: 'lib/bin.js' } },
  entry = true,
  sharp = wasmFiles()
} = {}) {
  const files = {
    'package.json': JSON.stringify(rootManifest),
    'node_modules/@deepseek-ai/dsh/package.json': JSON.stringify(dshManifest),
    ...sharp
  }
  if (entry) files['node_modules/@deepseek-ai/dsh/lib/bin.js'] = '// dsh cli\n'
  return files
}

function writeDirectory(files) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-core-'))
  for (const [path, bytes] of Object.entries(files)) {
    const full = join(dir, ...path.split('/'))
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, bytes)
  }
  return dir
}

function withCore(options, run) {
  const dir = writeDirectory(coreFiles(options))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a pkg npm-path directory payload satisfies the desktop directory core contract', () => {
  withCore({}, dir => {
    const result = checkDesktopDirectoryCore(dir)
    assert.deepEqual(result.problems, [])
    assert.equal(result.dshVersion, '0.4.0-rc.1')
    assert.equal(result.sharpVersion, '0.35.5')
    assert.equal(result.wasmVersion, '0.35.5')
  })
})

test('a source-built payload without a root dependency field still passes via the nested dsh manifest', () => {
  // release-from-source.yml 会把根 package.json 重写成只有 name/version/private/description；
  // 桌面端此时回退读取 node_modules/@deepseek-ai/dsh/package.json 的版本。
  const rootManifest = { name: 'deepseek-harness-pkg', version: '0.4.0-rc.1', private: true, description: 'Source-built pre-release' }
  withCore({ rootManifest }, dir => {
    const result = checkDesktopDirectoryCore(dir)
    assert.deepEqual(result.problems, [])
    assert.equal(result.dshVersion, '0.4.0-rc.1')
  })
})

test('a payload without the dsh CLI entry is rejected', () => {
  withCore({ entry: false }, dir => {
    const problems = checkDesktopDirectoryCore(dir).problems
    assert.ok(problems.some(problem => problem.includes('node_modules/@deepseek-ai/dsh/lib/bin.js')), '缺少入口必须报出来')
  })
})

test('a stale root dependency version is rejected', () => {
  const rootManifest = { name: 'deepseek-harness-pkg', version: '0.4.0-rc.1', private: true, dependencies: { '@deepseek-ai/dsh': '0.3.0-rc.5' } }
  withCore({ rootManifest }, dir => {
    const problems = checkDesktopDirectoryCore(dir).problems
    assert.ok(problems.some(problem => problem.includes('不一致')), '根清单与已装 dsh 版本不一致必须报出来')
  })
})

test('a nested package with the wrong name is rejected', () => {
  const dshManifest = { name: 'dsh-core', version: '0.4.0-rc.1' }
  withCore({ dshManifest }, dir => {
    const problems = checkDesktopDirectoryCore(dir).problems
    assert.ok(problems.some(problem => problem.includes('不是 @deepseek-ai/dsh')), '嵌套包名不对必须报出来')
  })
})

test('a raw npm-installed core without the wasm fallback is rejected (desktop #1845)', () => {
  // 桌面端 npm 渠道 `pnpm add @deepseek-ai/dsh@<version>` 装出来的原始形态：
  // sharp 没有 wasm 短路补丁，也没有 @img/sharp-wasm32 / @emnapi/runtime / tslib。
  const upstreamSharp = {
    'node_modules/sharp/package.json': JSON.stringify({ name: 'sharp', version: '0.35.5' }),
    'node_modules/sharp/dist/sharp.cjs': '// upstream sharp\nif (!sharp) { switch (runtimePlatform) { case "linux-x64": sharp = require("@img/sharp-linux-x64/sharp.node") } }\n'
  }
  withCore({ sharp: upstreamSharp, rootManifest: { name: 'dsh-core', private: true, dependencies: { '@deepseek-ai/dsh': '0.3.0-rc.5' } }, dshManifest: { name: '@deepseek-ai/dsh', version: '0.3.0-rc.5' } }, dir => {
    const problems = checkDesktopDirectoryCore(dir).problems
    assert.ok(problems.some(problem => problem.includes('wasm 短路补丁')), '缺少 sharp 补丁必须报出来')
    assert.ok(problems.some(problem => problem.includes('@img/sharp-wasm32')), '缺少 wasm 包必须报出来')
    assert.ok(problems.some(problem => problem.includes('@emnapi/runtime')), '缺少 wasm 运行时依赖必须报出来')
    assert.ok(problems.some(problem => problem.includes('tslib')), '缺少 tslib 必须报出来')
  })
})

test('non-Linux payloads only need the sharp patch, not the wasm packages', () => {
  const nonLinuxSharp = {
    'node_modules/sharp/package.json': JSON.stringify({ name: 'sharp', version: '0.35.5' }),
    'node_modules/sharp/dist/sharp.cjs': patchedSharp
  }
  withCore({ sharp: nonLinuxSharp }, dir => {
    assert.ok(checkDesktopDirectoryCore(dir, { requireWasm: true }).problems.length > 0)
    assert.deepEqual(checkDesktopDirectoryCore(dir, { requireWasm: false }).problems, [])
  })
})

test('a literal null nested manifest is rejected instead of passing with dshVersion null', () => {
  withCore({ dshManifest: null }, (dir) => {
    const result = checkDesktopDirectoryCore(dir)
    assert.equal(result.dshVersion, null)
    assert.ok(result.problems.some(problem => problem.includes('不是 JSON 对象')), '字面量 null 清单必须报错')
  })
})

test('a payload missing the wasm loader glue file names the missing file', () => {
  const sharp = wasmFiles()
  delete sharp['node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.js']
  withCore({ sharp }, (dir) => {
    const problems = checkDesktopDirectoryCore(dir).problems
    assert.ok(problems.some(problem => problem.includes('sharp-wasm32-0.35.5.node.js')), `缺少胶水文件必须点名报错: ${problems.join(' | ')}`)
  })
})

test('the CLI exits non-zero for a broken payload and zero for a complete one', () => {
  const script = fileURLToPath(new URL('./check-desktop-directory-core.mjs', import.meta.url))
  const broken = writeDirectory(coreFiles({
    sharp: {
      'node_modules/sharp/package.json': JSON.stringify({ name: 'sharp', version: '0.35.5' }),
      'node_modules/sharp/dist/sharp.cjs': '// upstream sharp\n'
    }
  }))
  const good = writeDirectory(coreFiles())
  try {
    const failed = spawnSync(process.execPath, [script, `--dir=${broken}`], { encoding: 'utf8', timeout: 15000 })
    assert.equal(failed.status, 1, failed.stderr)
    assert.ok(failed.stderr.includes('未通过'), failed.stderr)
    const passed = spawnSync(process.execPath, [script, `--dir=${good}`], { encoding: 'utf8', timeout: 15000 })
    assert.equal(passed.status, 0, passed.stderr)
    assert.ok(passed.stdout.includes('通过'), passed.stdout)
  } finally {
    rmSync(broken, { recursive: true, force: true })
    rmSync(good, { recursive: true, force: true })
  }
})
