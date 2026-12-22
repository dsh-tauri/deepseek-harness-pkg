import { replaceOnce } from '../scripts/patch-anchors.mjs'

export default {
  name: '@deepseek-ai/dsh-session',
  file: 'lib/types/fork.js',
  summary: 'fork 历史对话时继承源会话当前记录的权限',
  markers: ['const dshTauriForkPermissions = new Map();'],
  apply(source) {
    replaceOnce(source, /function\s+buildForkSeed\(\s*events\s*,\s*boundary\s*\)/u, '$&', 'fork seed 参数')
    return replaceOnce(
      source,
      /return\s+(prefix\.concat\(\s*openTurnClosers\(\s*prefix\s*,\s*\{\s*kind:\s*["']forked["']\s*,?\s*\}\s*\)\s*\))\s*;?/u,
      (_match, seed) => `const dshTauriForkSeed = ${seed};
    const dshTauriForkPermissions = new Map();
    for (const event of events.slice(boundary + 1)) {
      if (event.type === 'permission/preset' || event.type === 'sandbox/mode' || event.type === 'approval/policy') {
        dshTauriForkPermissions.set(event.type, event);
      }
    }
    for (const event of [...dshTauriForkPermissions.values()].sort((a, b) => a.seq - b.seq)) {
      dshTauriForkSeed.push({ ...event, seq: SessionSeq(dshTauriForkSeed.length) });
    }
    return dshTauriForkSeed;`,
      'fork 当前权限继承',
    )
  },
}
