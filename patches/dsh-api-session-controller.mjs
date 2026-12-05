import { replaceOnce } from '../scripts/patch-anchors.mjs'

export default {
  name: '@deepseek-ai/dsh-api-session-controller',
  file: 'lib/client.js',
  summary: 'retained Client Sessions keep their projection store after removal',
  markers: ['/*dshTauriRetainedProjectionStore*/', '/*dshTauriReleasedProjectionStore*/'],
  apply(source) {
    const retained = replaceOnce(
      source,
      /!durableSubagent\s*&&\s*\(\s*catalog\s*===\s*(?:void\s+0|undefined)\s*\|\|\s*catalog\.length\s*===\s*0\s*\)/u,
      '!durableSubagent&&/*dshTauriRetainedProjectionStore*/!this.sessions.has(sessionId)&&(catalog===void 0||catalog.length===0)',
      'retained Session projection-store cleanup',
    )
    return replaceOnce(
      retained,
      /this\.addresses\.delete\(sessionId\)(\s*[,;]\s*)(this\.pruneEngagement\(sessionId\s*,\s*this\.retainedIds\(this\.summaries\)\))/u,
      (_match, separator, prune) => `this.addresses.delete(sessionId)${separator}(()=>{
        /*dshTauriReleasedProjectionStore*/
        const catalog = this.projectionStores.get(sessionId)?.values().subagentCatalog;
        if (!this.summaries.some(summary => summary.sessionId === sessionId)
          && this.subagentAddress(sessionId) === undefined
          && (catalog === undefined || catalog.length === 0)
          && this.projectionStores.delete(sessionId)) {
          this.notifier.markDirty();
        }
      })()${separator}${prune}`,
      'released Session projection-store cleanup',
    )
  },
}
