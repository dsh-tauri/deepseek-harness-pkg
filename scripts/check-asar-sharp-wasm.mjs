#!/usr/bin/env node
// 校验最终发布的 Electron 载荷（asar）或目录载荷（ZIP/本地核心目录）里带着
// Electron+Linux 需要的 sharp WebAssembly 回退。
//
// Linux 上的 Electron 动态链接系统 GLib，把 g_object_* 暴露到进程全局；sharp 预编译的
// libvips 自带静态 GLib 并导出同名符号，原生 addon 的 g_object_unref 绑到 Electron 那份
// glib，在 libuv 工作线程里 SIGSEGV（electron/electron#46323）。产物里的 dist/sharp.cjs
// 因此打过补丁，Electron + Linux 先加载 @img/sharp-wasm32；桌面端的 asar-native.cjs 也
// 只在 asar 内存在 node_modules/@img/sharp-wasm32 时才放行 sharp，否则直接拒绝加载
// （desktop issue #1504 / #1500）。
//
// wasm 包自己还要 @emnapi/runtime，后者要 tslib。三者缺任何一个，补丁里的 require 都会
// 失败并静默回落到原生二进制，Linux 上的图片能力整体不可用，而「文件都在」的浅校验
// 发现不了（desktop issue #1689）。所以载荷必须显式声明、逐项校验：
//   1. node_modules/sharp 存在，版本与 @img/sharp-wasm32 一致；
//   2. node_modules/sharp/dist/sharp.cjs 带 wasm 短路补丁（分支 + 加载调用都要在）；
//   3. node_modules/@img/sharp-wasm32 的 exports["./sharp.node"] 指向的文件在载荷里；
//   4. node_modules/@img/sharp-wasm32/lib 下有合法 .wasm（魔数 + 版本号 1）；
//   5. node_modules/@emnapi/runtime 与 node_modules/tslib 存在，且各自的加载入口在载荷里。
//
// 不依赖 @electron/asar：asar 按文件头格式直接读，目录载荷按 fs 读，零依赖、可离线运行。
//
// 用法:
//   node scripts/check-asar-sharp-wasm.mjs --asar=<产物.asar>
//     要求 asar 内带 wasm 回退（npm 发布路径）。
//   node scripts/check-asar-sharp-wasm.mjs --dir=<build_dir>
//     要求目录载荷（ZIP / 本地核心目录）带 wasm 回退。
//   node scripts/check-asar-sharp-wasm.mjs --asar=<产物.asar> --require-wasm=false
//     只检查 sharp 补丁标记，不要求 wasm 包（仅非 Linux 产物使用；Linux 产物在两条发布路径上都要求 wasm 包）。
import { closeSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PATCHES, isPatched } from './core-patches.mjs'

const SHARP_PATCH = PATCHES.find(entry => entry.name === 'sharp')
// 补丁在 dist/sharp.cjs 里插入的那行 wasm 加载调用；只有 if 分支而没有这行调用，
// sharp 仍然拿不到 wasm 副本，等于没打补丁。
const SHARP_WASM_REQUIRE = 'require("@img/sharp-wasm32/sharp.node")'
// wasm 包的运行时依赖链：@img/sharp-wasm32 -> @emnapi/runtime -> tslib。
const RUNTIME_DEPENDENCIES = [
  { name: '@emnapi/runtime', reason: '@img/sharp-wasm32 的运行时依赖' },
  { name: 'tslib', reason: '@emnapi/runtime 的运行时依赖' },
]

const args = process.argv.slice(2)
const argValue = (name, fallback) => {
  const hit = args.find(arg => arg.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

export function readArchive(path) {
  const fd = openSync(path, 'r')
  const head = Buffer.alloc(16)
  readSync(fd, head, 0, 16, 0)
  const headerSize = head.readUInt32LE(4)
  const jsonSize = head.readUInt32LE(12)
  const json = Buffer.alloc(jsonSize)
  readSync(fd, json, 0, jsonSize, 16)
  const header = JSON.parse(json.toString('utf8'))
  const base = 8 + headerSize
  return {
    header,
    read(entry) {
      const buffer = Buffer.alloc(entry.size)
      readSync(fd, buffer, 0, entry.size, base + Number(entry.offset))
      return buffer
    },
    close() {
      closeSync(fd)
    }
  }
}

function resolveExport(exportsField, key) {
  const value = exportsField === undefined || exportsField === null ? undefined : exportsField[key]
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    for (const condition of ['require', 'node', 'default']) {
      if (typeof value[condition] === 'string') return value[condition]
    }
  }
  return undefined
}

// 包的加载入口：exports["."] 优先，其次 main，最后退回 index.js。
function resolveMain(manifest) {
  const exported = resolveExport(manifest.exports, '.')
  if (typeof exported === 'string' && exported !== '') return exported
  if (typeof manifest.main === 'string' && manifest.main !== '') return manifest.main
  return './index.js'
}

function findChild(node, parts) {
  let current = node
  for (const part of parts) {
    if (current === undefined || current === null) return undefined
    const children = current.files !== undefined ? current.files : current
    current = children[part]
  }
  return current
}

function findEntry(node, parts) {
  const current = findChild(node, parts)
  if (current === undefined || current === null) return undefined
  return current.files !== undefined ? undefined : current
}

function findDir(node, parts) {
  const current = findChild(node, parts)
  if (current === undefined || current === null) return undefined
  return current.files !== undefined ? current.files : undefined
}

function archiveTree(path) {
  const archive = readArchive(resolve(path))
  return {
    label: 'asar',
    entry: parts => findEntry(archive.header, parts),
    dir: parts => findDir(archive.header, parts),
    read: entry => archive.read(entry),
    close: () => archive.close(),
  }
}

function directoryTree(root) {
  const abs = parts => join(root, ...parts)
  return {
    label: '目录载荷',
    entry(parts) {
      try {
        return statSync(abs(parts)).isFile() ? { path: abs(parts) } : undefined
      } catch {
        return undefined
      }
    },
    dir(parts) {
      let entries
      try {
        entries = readdirSync(abs(parts), { withFileTypes: true })
      } catch {
        return undefined
      }
      const files = {}
      for (const entry of entries) {
        if (entry.isFile()) files[entry.name] = { path: join(abs(parts), entry.name) }
      }
      return files
    },
    read: entry => readFileSync(entry.path),
    close() {},
  }
}

function checkDependency(tree, name, reason, problems) {
  const parts = ['node_modules', ...name.split('/')]
  const manifestEntry = tree.entry([...parts, 'package.json'])
  if (manifestEntry === undefined) {
    problems.push(`${tree.label} 内缺少 node_modules/${name}（${reason}）`)
    return null
  }
  const manifest = JSON.parse(tree.read(manifestEntry).toString('utf8'))
  const entryPath = posix.join('node_modules', ...name.split('/'), resolveMain(manifest).replace(/^\.\//, ''))
  if (tree.entry(entryPath.split('/')) === undefined) {
    problems.push(`${tree.label} 内缺少 ${name} 的加载入口 ${entryPath}`)
  }
  return manifest.version ?? null
}

function inspect(tree, { requireWasm = true } = {}) {
  const problems = []

  const sharpPackage = tree.entry(['node_modules', 'sharp', 'package.json'])
  if (sharpPackage === undefined) {
    problems.push(`${tree.label} 内缺少 node_modules/sharp/package.json`)
  }

  let sharpVersion = null
  if (sharpPackage !== undefined) {
    sharpVersion = JSON.parse(tree.read(sharpPackage).toString('utf8')).version
  }

  const sharpEntry = tree.entry(['node_modules', 'sharp', 'dist', 'sharp.cjs'])
  if (sharpEntry === undefined) {
    problems.push(`${tree.label} 内缺少 node_modules/sharp/dist/sharp.cjs`)
  } else {
    const source = tree.read(sharpEntry).toString('utf8')
    // 只查标记不够：标记在、短路分支被删掉或加载调用被改坏，Linux 上照样回退不了。
    if (SHARP_PATCH === undefined || !isPatched(source, SHARP_PATCH)) {
      problems.push(`${tree.label} 内的 node_modules/sharp/dist/sharp.cjs 没有 Electron+Linux 的 wasm 短路补丁`)
    } else if (!source.includes(SHARP_WASM_REQUIRE)) {
      problems.push(`${tree.label} 内的 node_modules/sharp/dist/sharp.cjs 的 wasm 短路分支里没有 ${SHARP_WASM_REQUIRE}`)
    } else {
      // 位置也算契约：原生 switch 的每个 case 都无条件 `sharp = require(...)`，
      // 短路块一旦落进保护 switch 的 `if (!sharp)` 里，wasm 会被原生二进制覆盖，
      // 表现是两者都被加载（run 43351855853）。所以短路块与 switch 之间必须还隔着
      // 那个包住 switch 的 `if (!sharp) { try {`。
      const guard = source.indexOf(SHARP_PATCH.markers[1])
      const nativeSwitch = source.indexOf('switch (runtimePlatform)')
      const outside = guard !== -1 && nativeSwitch > guard
        && /if \(!sharp\) \{\s*\n\s*try \{\s*$/u.test(source.slice(guard, nativeSwitch))
      if (!outside) {
        problems.push(`${tree.label} 内的 node_modules/sharp/dist/sharp.cjs 的 wasm 短路块没有放在保护原生分派的 if (!sharp) 之外，实际会被原生二进制覆盖`)
      }
    }
  }

  let wasmVersion = null
  if (requireWasm) {
    const wasmPackage = tree.entry(['node_modules', '@img', 'sharp-wasm32', 'package.json'])
    if (wasmPackage === undefined) {
      problems.push(`${tree.label} 内缺少 node_modules/@img/sharp-wasm32/package.json`)
    } else {
      const manifest = JSON.parse(tree.read(wasmPackage).toString('utf8'))
      wasmVersion = manifest.version
      if (sharpVersion !== null && wasmVersion !== sharpVersion) {
        problems.push(`@img/sharp-wasm32 版本 ${wasmVersion} 与 sharp ${sharpVersion} 不一致`)
      }
      // require("@img/sharp-wasm32/sharp.node") 走 exports，落点是 index.cjs；
      // 打包把 loader 弄丢的话，wasm 包在、二进制在，require 依然失败。
      const loader = resolveExport(manifest.exports, './sharp.node')
      if (loader === undefined) {
        problems.push('@img/sharp-wasm32 的 exports 里没有 "./sharp.node"')
      } else {
        const loaderPath = posix.join('node_modules', '@img', 'sharp-wasm32', loader.replace(/^\.\//, ''))
        if (tree.entry(loaderPath.split('/')) === undefined) {
          problems.push(`${tree.label} 内缺少 @img/sharp-wasm32 的加载入口 ${loaderPath}`)
        }
      }
    }

    const wasmLib = tree.dir(['node_modules', '@img', 'sharp-wasm32', 'lib'])
    if (wasmLib === undefined) {
      problems.push(`${tree.label} 内缺少 node_modules/@img/sharp-wasm32/lib`)
    } else {
      const binaries = Object.entries(wasmLib).filter(([name]) => name.endsWith('.wasm'))
      if (binaries.length === 0) {
        problems.push(`${tree.label} 内的 node_modules/@img/sharp-wasm32/lib 下没有 .wasm 文件`)
      }
      for (const [name, binary] of binaries) {
        const bytes = tree.read(binary)
        // \0asm 之后 4 字节是版本号，规范目前只有 1。只比值不够：坏的二进制
        // 也能对上魔数，版本号能挡掉明显无效的模块（完整校验要引 validator，不值当）。
        const magic = bytes.length >= 8 && bytes.subarray(0, 4).equals(Buffer.from([0x00, 0x61, 0x73, 0x6d]))
        const versionOne = magic && bytes.readUInt32LE(4) === 1
        if (!versionOne) {
          problems.push(`${tree.label} 内的 node_modules/@img/sharp-wasm32/lib/${name} 不是合法的 wasm 模块`)
        }
      }
    }

    for (const dependency of RUNTIME_DEPENDENCIES) {
      checkDependency(tree, dependency.name, dependency.reason, problems)
    }
  }

  tree.close()
  return { problems, sharpVersion, wasmVersion }
}

export function checkAsar(path, { requireWasm = true } = {}) {
  return inspect(archiveTree(path), { requireWasm })
}

export function checkDirectory(path, { requireWasm = true } = {}) {
  return inspect(directoryTree(resolve(path)), { requireWasm })
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const label = '[check-sharp-wasm]'
  const asarPath = argValue('asar', '')
  const dirPath = argValue('dir', '')
  if ((asarPath === '') === (dirPath === '')) {
    console.error('用法: node scripts/check-asar-sharp-wasm.mjs --asar=<产物.asar> | --dir=<载荷目录> [--require-wasm=false]')
    process.exit(2)
  }

  const requireWasm = argValue('require-wasm', 'true') !== 'false'
  const target = asarPath !== '' ? asarPath : dirPath
  const { problems, sharpVersion, wasmVersion } = asarPath !== ''
    ? checkAsar(asarPath, { requireWasm })
    : checkDirectory(dirPath, { requireWasm })

  if (problems.length > 0) {
    console.error(`${label} ${target} 未通过：`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }

  const wasmNote = requireWasm ? ` + @img/sharp-wasm32 ${wasmVersion} + @emnapi/runtime + tslib` : ''
  console.log(`${label} ${target} 通过：sharp ${sharpVersion}${wasmNote} 已随包，wasm 短路补丁已生效`)
}
