import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import fork from '../patches/dsh-session-fork.mjs'
import session from '../patches/dsh-session.mjs'

const FORK_SOURCE = `export function buildForkSeed(events, boundary) {
  const prefix = events.slice(0, boundary + 1);
  prefix.push({ type: 'session/end-seed', seq: SessionSeq(boundary + 1), time: events[boundary].time, data: { inherited: true } });
  return prefix.concat(openTurnClosers(prefix, { kind: 'forked' }));
}`

function loadFork(source, closers = () => []) {
  const start = source.indexOf('function buildForkSeed(')
  assert.notEqual(start, -1, 'missing upstream buildForkSeed function')
  const body = source.indexOf('{', start)
  let depth = 0
  for (let i = body; i < source.length; i++) {
    if (source[i] === '{') depth++
    if (source[i] === '}' && --depth === 0) {
      return new Function('openTurnClosers', 'SessionSeq', `${source.slice(start, i + 1)}; return buildForkSeed;`)(closers, seq => seq)
    }
  }
  assert.fail('unclosed upstream buildForkSeed function')
}

function events(...entries) {
  return entries.map(([type, data], seq) => Object.freeze({
    type, data: Object.freeze(data), seq, time: seq + 1000,
  }))
}

function sourceHistory() {
  return Object.freeze(events(
    ['permission/preset', { preset: 'workspace-write' }],
    ['sandbox/mode', { mode: 'workspace-write' }],
    ['approval/policy', { policy: 'ask' }],
    ['turn/start', { turn: 1 }],
    ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
    ['permission/preset', { preset: 'danger-full-access' }],
    ['sandbox/mode', { mode: 'danger-full-access' }],
    ['approval/policy', { policy: 'never' }],
    ['turn/start', { turn: 2 }],
  ))
}

for (const patch of [fork, session]) {
  test(`${patch.file}: historical fork keeps current Full access without copying the later turn`, () => {
    const history = sourceHistory()
    const before = structuredClone(history)
    const pristine = loadFork(FORK_SOURCE)(history, 4)
    assert.equal(pristine.findLast(event => event.type === 'sandbox/mode').data.mode, 'workspace-write')
    const seed = loadFork(patch.apply(FORK_SOURCE))(history, 4)
    assert.deepEqual(seed.slice(0, 5), history.slice(0, 5))
    assert.deepEqual(seed[5], { type: 'session/end-seed', seq: 5, time: 1004, data: { inherited: true } })
    assert.deepEqual(seed.slice(6).map(event => [event.type, event.data]), [
      ['permission/preset', { preset: 'danger-full-access' }],
      ['sandbox/mode', { mode: 'danger-full-access' }],
      ['approval/policy', { policy: 'never' }],
    ])
    assert.deepEqual(seed.map(event => event.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8])
    assert.deepEqual(history, before)
  })

  test(`${patch.file}: later permission reductions and custom combinations retain their values`, () => {
    for (const [preset, mode, policy] of [
      ['workspace-write', 'workspace-write', 'ask'],
      ['custom', 'read-only', 'never'],
      ['full-alias', 'danger-full-access', 'ask'],
    ]) {
      const history = events(
        ['permission/preset', { preset: 'danger-full-access' }],
        ['sandbox/mode', { mode: 'danger-full-access' }],
        ['approval/policy', { policy: 'never' }],
        ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
        ['permission/preset', { preset }],
        ['sandbox/mode', { mode }],
        ['approval/policy', { policy }],
      )
      const seed = loadFork(patch.apply(FORK_SOURCE))(history, 3)
      assert.deepEqual(seed.slice(5).map(event => event.data), [{ preset }, { mode }, { policy }])
    }
  })

  test(`${patch.file}: only the last fact of each permission type is appended in source order`, () => {
    const history = events(
      ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
      ['permission/preset', { preset: 'old-alias' }],
      ['sandbox/mode', { mode: 'danger-full-access' }],
      ['approval/policy', { policy: 'never' }],
      ['permission/preset', { preset: 'new-alias' }],
      ['model/selection', { provider: 'excluded', model: 'excluded' }],
    )
    const seed = loadFork(patch.apply(FORK_SOURCE))(history, 0)
    assert.deepEqual(seed.slice(2).map(event => [event.type, event.data]), [
      ['sandbox/mode', { mode: 'danger-full-access' }],
      ['approval/policy', { policy: 'never' }],
      ['permission/preset', { preset: 'new-alias' }],
    ])
    assert.deepEqual(seed.map(event => event.seq), [0, 1, 2, 3, 4])
  })

  test(`${patch.file}: current permissions follow synthetic closers without extending the inherited prefix`, () => {
    let calls = 0
    const closer = { type: 'turn/end', seq: 5, time: 1003, data: { turn: 1, reason: { kind: 'forked' } } }
    const build = loadFork(patch.apply(FORK_SOURCE), (prefix, reason) => {
      calls++
      assert.equal(prefix.length, 5)
      assert.equal(prefix.at(-1).type, 'session/end-seed')
      assert.deepEqual(reason, { kind: 'forked' })
      return [closer]
    })
    const history = sourceHistory()
    const seed = build(history, 3)
    assert.equal(calls, 1)
    assert.deepEqual(seed.slice(0, 4), history.slice(0, 4))
    assert.equal(seed[4].type, 'session/end-seed')
    assert.equal(seed[5], closer)
    assert.deepEqual(seed.slice(6).map(event => event.seq), [6, 7, 8])
    assert.equal(seed.at(-1).data.policy, 'never')
  })

  test(`${patch.file}: legacy missing knobs are not synthesized from the preset identity`, () => {
    const history = events(
      ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
      ['permission/preset', { preset: 'danger-full-access' }],
    )
    const seed = loadFork(patch.apply(FORK_SOURCE))(history, 0)
    assert.deepEqual(seed.slice(2).map(event => event.type), ['permission/preset'])
    assert.deepEqual(seed.at(-1).data, { preset: 'danger-full-access' })
  })

  test(`${patch.file}: a cut with no later permission facts retains the original seed`, () => {
    const history = sourceHistory()
    assert.deepEqual(loadFork(patch.apply(FORK_SOURCE))(history, 8), loadFork(FORK_SOURCE)(history, 8))
  })

  test(`${patch.file}: missing, ambiguous or renamed fork anchors stop patching`, () => {
    assert.throws(() => patch.apply('function buildForkSeed() {}'), /命中/u)
    assert.throws(() => patch.apply(`${FORK_SOURCE}\n${FORK_SOURCE}`), /命中/u)
    assert.throws(() => patch.apply(FORK_SOURCE.replace('events, boundary', 'source, boundary')), /命中/u)
  })

  for (const version of ['0.2.2-rc.5', '0.2.3-alpha.3']) {
    test(`${patch.file}: executes the patched published ${version} fork implementation`, {
      skip: process.env.DSH_PERMISSION_FIXTURE_ROOT === undefined,
    }, () => {
      const file = join(process.env.DSH_PERMISSION_FIXTURE_ROOT, version, 'dsh-session', 'package', patch.file)
      const original = readFileSync(file, 'utf8')
      const history = sourceHistory()
      assert.equal(loadFork(original)(history, 4).findLast(event => event.type === 'sandbox/mode').data.mode, 'workspace-write')
      const result = loadFork(patch.apply(original))(history, 4)
      assert.equal(result.findLast(event => event.type === 'sandbox/mode').data.mode, 'danger-full-access')
      assert.equal(result.findLast(event => event.type === 'approval/policy').data.policy, 'never')
      assert.deepEqual(result.slice(0, 5), history.slice(0, 5))
      assert.deepEqual(result.map(event => event.seq), [0, 1, 2, 3, 4, 5, 6, 7, 8])
    })
  }
}
