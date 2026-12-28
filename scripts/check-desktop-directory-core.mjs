#!/usr/bin/env node
// 校验目录载荷（build_dir / ZIP 解压产物）是否满足桌面端「托管目录核心」的交付契约。
//
// 背景（desktop issue #1845）：Linux Electron 下桌面端护栏拒绝 @img/sharp-*-linux*，
// sharp 只能回退 @img/sharp-wasm32。桌面端 npm 渠道只执行
// `pnpm add @deepseek-ai/dsh@<version>`，装出来的是上游原包：sharp 未打 wasm 短路补丁，
// 也没有 @img/sharp-wasm32 / @emnapi/runtime / tslib 运行时链，图片上传必然报
// ERR_DSH_SHARP_ELECTRON_LINUX。pkg 目录载荷（npm 与 source 两条发布路径的
// deepseek-harness-pkg-<platform>.zip）同时声明了 wasm 运行时依赖并套用了 sharp 补丁，
// 因而是桌面端目录核心的权威交付物。本脚本把这份契约落成发布门禁：
//   1. node_modules/@deepseek-ai/dsh/package.json 存在且 name/version 合规；
//   2. node_modules/@deepseek-ai/dsh/lib/bin.js 存在（桌面端 core_entry_exists 的入口）；
//   3. 根 package.json 声明了 dependencies["@deepseek-ai/dsh"] 时，版本必须与已装 dsh 一致
//      （源码路径会重写根清单、不保留该字段，桌面端回退读取嵌套 package.json，故不强制）；
//   4. 复用 check-asar-sharp-wasm.mjs 的目录检查：sharp 补丁 + wasm 包及运行时依赖链。
//
// 用法:
//   node scripts/check-desktop-directory-core.mjs --dir=build_dir [--require-wasm=true|false]
//   Linux 产物必须 --require-wasm=true；Windows/macOS 产物为 false（只校验 sharp 补丁）。
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkDirectory } from './check-asar-sharp-wasm.mjs'

const label = '[check-desktop-directory-core]'
const args = process.argv.slice(2)
const argValue = (name, fallback) => {
  const hit = args.find(arg => arg.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

function readJson(file, problems, what) {
  if (!existsSync(file)) {
    problems.push(`${what} 不存在`)
    return null
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    problems.push(`${what} 不是合法 JSON: ${error.message}`)
    return null
  }
}

export function checkDesktopDirectoryCore(path, { requireWasm = true } = {}) {
  const root = resolve(path)
  const problems = []
  const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  const manifest = readJson(join(root, 'package.json'), problems, '根 package.json')
  const dshManifest = readJson(join(dshDir, 'package.json'), problems, 'node_modules/@deepseek-ai/dsh/package.json')

  let dshVersion = null
  if (dshManifest !== null) {
    if (dshManifest.name !== '@deepseek-ai/dsh') {
      problems.push(`node_modules/@deepseek-ai/dsh 的包名是 ${JSON.stringify(dshManifest.name)}，不是 @deepseek-ai/dsh`)
    }
    if (typeof dshManifest.version !== 'string' || dshManifest.version === '') {
      problems.push('node_modules/@deepseek-ai/dsh/package.json 缺少 version')
    } else {
      dshVersion = dshManifest.version
    }
  }

  const declared = manifest?.dependencies?.['@deepseek-ai/dsh']
  if (typeof declared === 'string' && dshVersion !== null && declared !== dshVersion) {
    problems.push(`根 package.json 声明的 @deepseek-ai/dsh ${declared} 与已安装的 ${dshVersion} 不一致`)
  }

  const entry = join(dshDir, 'lib', 'bin.js')
  let entryOk = false
  try {
    entryOk = statSync(entry).isFile()
  } catch {}
  if (!entryOk) {
    problems.push('缺少桌面端目录核心入口 node_modules/@deepseek-ai/dsh/lib/bin.js')
  }

  const sharp = checkDirectory(root, { requireWasm })
  problems.push(...sharp.problems)

  return { problems, dshVersion, sharpVersion: sharp.sharpVersion, wasmVersion: sharp.wasmVersion }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const dir = argValue('dir', '')
  if (dir === '') {
    console.error(`${label} 用法: node scripts/check-desktop-directory-core.mjs --dir=<目录核心载荷> [--require-wasm=true|false]`)
    process.exit(2)
  }
  const requireWasm = argValue('require-wasm', 'true') !== 'false'
  const target = resolve(dir)
  const { problems, dshVersion, sharpVersion, wasmVersion } = checkDesktopDirectoryCore(target, { requireWasm })
  if (problems.length > 0) {
    console.error(`${label} ${target} 未通过：`)
    for (const problem of problems) console.error(`  - ${problem}`)
    console.error(`${label} 这不是一个可供桌面端目录核心渠道直接使用的载荷：Linux Electron 需要 sharp wasm 回退链和 sharp 补丁（desktop issue #1845）。`)
    process.exit(1)
  }
  const wasmNote = requireWasm ? ` + @img/sharp-wasm32 ${wasmVersion} + @emnapi/runtime + tslib` : ''
  console.log(`${label} ${target} 通过：dsh ${dshVersion ?? '未知'}、sharp ${sharpVersion}${wasmNote}，目录核心入口与补丁已就绪`)
}
