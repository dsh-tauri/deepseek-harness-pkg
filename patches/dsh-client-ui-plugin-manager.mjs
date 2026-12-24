import { countMatches, insertAfter } from '../scripts/patch-anchors.mjs'

// 桌面端把 dsh-tauri-* 的 bundle（桌面 UI、壳内扩展）当成外壳的一部分，不应该出现在
// 「插件」面板里让用户禁用/卸载。上游的 listed 只排除 HIDDEN_BUNDLES，这里再按名字
// 前缀过滤一条。
//
// 0.3.x 的 listed filter 内联写 `!HIDDEN_BUNDLES.has(pkg.name) && ...`；
// 0.4.0-alpha.1 起改为 `listedInPlugins(bundle, desktop)` helper，首个条件为
// `HIDDEN_BUNDLES.has(bundle.name) || ...`。两种布局都在 listed 判定里追加
// dsh-tauri-* 前缀条件，只认匹配到的那一种，且旧/新锚点合计必须恰好命中一处。
const WHAT = '插件面板隐藏 dsh-tauri-* bundle'
const LEGACY_ANCHOR = /!HIDDEN_BUNDLES\.has\(pkg\.name\)\s*&&/u
const HELPER_ANCHOR =
  /function\s+listedInPlugins\s*\(\s*bundle\s*,\s*desktop\s*\)\s*\{\s*if\s*\(\s*HIDDEN_BUNDLES\.has\(bundle\.name\)/u

export default {
  name: '@deepseek-ai/dsh-client-ui-plugin-manager',
  file: 'lib/client.js',
  summary: WHAT,
  markers: ['name.startsWith("dsh-tauri")'],
  apply(source) {
    const legacyHits = countMatches(source, LEGACY_ANCHOR)
    const helperHits = countMatches(source, HELPER_ANCHOR)
    const totalHits = legacyHits + helperHits
    if (totalHits !== 1) {
      throw new Error(
        `${WHAT}: 上游 listed 过滤锚点命中 ${totalHits} 处（旧形态 ${legacyHits}，新 helper ${helperHits}），期望恰好 1 处`,
      )
    }
    if (legacyHits === 1) {
      return insertAfter(
        source,
        LEGACY_ANCHOR,
        ' !pkg.name.startsWith("dsh-tauri") &&',
        WHAT,
      )
    }
    return insertAfter(
      source,
      HELPER_ANCHOR,
      ' || bundle.name.startsWith("dsh-tauri")',
      WHAT,
    )
  },
}
