import { replaceOnce } from '../scripts/patch-anchors.mjs'

export default {
  name: '@deepseek-ai/dsh-api-session-controller',
  file: 'lib/client.js',
  summary: 'retained Client Sessions keep their projection store after removal',
  markers: ['/*dshTauriRetainedProjectionStore*/'],
  apply(source) {
    return replaceOnce(
      source,
      /!durableSubagent\s*&&\s*\(\s*catalog\s*===\s*(?:void\s+0|undefined)\s*\|\|\s*catalog\.length\s*===\s*0\s*\)/u,
      '!durableSubagent&&/*dshTauriRetainedProjectionStore*/!this.sessions.has(sessionId)&&(catalog===void 0||catalog.length===0)',
      'retained Session projection-store cleanup',
    )
  },
}
