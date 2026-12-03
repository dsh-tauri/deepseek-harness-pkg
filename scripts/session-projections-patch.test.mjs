import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { webcrypto } from 'node:crypto'
import vm from 'node:vm'
import { before, describe, test } from 'node:test'
import patch from '../patches/dsh-api-session-controller.mjs'
import { applyCorePatch } from './core-patches.mjs'

const MODULE_ID = '@deepseek-ai/dsh-api-session-controller'
const SESSION_ID = 'session-projection-retention'
const RELEASES = ['0.2.2-rc.5', '0.2.3-alpha.3']
const fixtureRoot = process.env.DSH_PERMISSION_FIXTURE_ROOT
const missingFixtures = fixtureRoot === undefined || fixtureRoot.length === 0
  ? 'Set DSH_PERMISSION_FIXTURE_ROOT to the prepared fixed-hash release samples.'
  : false

function bundlePath(version) {
  assert.notEqual(fixtureRoot, undefined)
  return join(fixtureRoot, version, 'dsh-api-session-controller', 'package', 'lib', 'client.js')
}

function loadManager(source, file) {
  const returns = [...source.matchAll(/return module\.exports\b;?/gu)]
  assert.equal(returns.length, 1, `${file}: expected one bundle factory return`)
  const offset = returns[0].index
  const injection = 'Object.defineProperty(module.exports,"__dshTauriSessionProjectionTests",{value:{SessionManager,ProjectionValueStore,Session}});'
  const instrumented = source.slice(0, offset) + injection + source.slice(offset)
  let registration
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(value) {
          assert.equal(registration, undefined, `${file}: expected one browser module registration`)
          registration = value
        },
      },
    },
    console,
    AbortController,
    AbortSignal,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    structuredClone,
    crypto: webcrypto,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
  }
  vm.runInNewContext(instrumented, sandbox, { filename: file, timeout: 5000 })
  assert.equal(registration?.id, MODULE_ID, `${file}: wrong browser module id`)
  assert.equal(typeof registration.factory, 'function', `${file}: missing module factory`)
  const external = {
    '@deepseek-ai/cordis': { Context: { filter: Symbol('context.filter') } },
    '@deepseek-ai/dsh-api-gateway/client': {
      RemoteJournalStream: class { constructor() { throw new Error('These tests must not open a journal stream.') } },
      isRemoteFailure: () => false,
    },
    '@deepseek-ai/dsh-client-store': {
      notifySubscribers(listeners) { for (const listener of [...listeners]) listener(); },
    },
  }
  const exported = registration.factory(name => {
    assert.ok(Object.hasOwn(external, name), `${file}: unexpected external dependency ${name}`)
    return external[name]
  })
  const manager = exported.__dshTauriSessionProjectionTests?.SessionManager
  assert.equal(typeof manager, 'function', `${file}: missing real bundled SessionManager`)
  return manager
}

function baseline(manager, sessionId, seq, values) {
  manager.handleControlFrame({
    type: 'baseline',
    value: { projections: { [sessionId]: { asOfSeq: seq, values } } },
  })
}

function control(manager, sessionId, seq, key, val) {
  manager.handleControlFrame({
    type: 'projection',
    sessionId,
    seq,
    changes: [{ key, val }],
  })
}

function ordinarySummary(sessionId) {
  return {
    sessionId,
    cwd: 'C:\\workspace',
    updatedAt: 1,
    blank: false,
    running: false,
    agentAvailable: true,
  }
}

function readPermission(face) {
  return face.getSnapshot()?.currentValue
}

function permission(currentValue) {
  return { currentValue }
}

function flushProjectionNotifications() {
  return new Promise(resolve => queueMicrotask(resolve))
}

for (const version of RELEASES) {
  describe(`session-controller ${version}`, { skip: missingFixtures }, () => {
    let PatchedManager
    let UnpatchedManager

    before(() => {
      const file = bundlePath(version)
      const source = readFileSync(file, 'utf8')
      const result = applyCorePatch(source, patch)
      assert.equal(result.changed, true, `${file}: expected a pristine bundle requiring the patch`)
      assert.ok(result.source.includes(patch.markers[0]), `${file}: postpatch marker missing`)
      assert.deepEqual(applyCorePatch(result.source, patch), { source: result.source, changed: false }, `${file}: patch must be idempotent`)
      PatchedManager = loadManager(result.source, file)
      UnpatchedManager = loadManager(source, `${file} (unpatched)`)
    })

    test('retained permission observer receives a new baseline and a sequenced downgrade', async t => {
      const manager = new PatchedManager({})
      t.after(() => manager.dispose())
      manager.handleSessionAdded(ordinarySummary(SESSION_ID))
      const session = manager.get(SESSION_ID)
      const face = session.projections.faceOf('permissions')
      const observed = []
      const unsubscribe = face.subscribe(() => observed.push(readPermission(face)))
      t.after(unsubscribe)
      baseline(manager, SESSION_ID, 10, { permissions: permission('workspace-write') })
      await flushProjectionNotifications()
      assert.equal(readPermission(face), 'workspace-write')

      manager.handleSessionRemoved(SESSION_ID)
      baseline(manager, SESSION_ID, 20, { permissions: permission('danger-full-access') })
      await flushProjectionNotifications()
      assert.equal(readPermission(face), 'danger-full-access')
      assert.ok(observed.includes('danger-full-access'), 'the existing observer must receive the new baseline')

      control(manager, SESSION_ID, 21, 'permissions', permission('workspace-write'))
      await flushProjectionNotifications()
      assert.equal(readPermission(face), 'workspace-write')
      assert.ok(observed.includes('workspace-write'), 'the existing observer must receive the sequenced downgrade')
    })

    test('unretained removal clears the projection store', async t => {
      const manager = new PatchedManager({})
      t.after(() => manager.dispose())
      manager.handleSessionAdded(ordinarySummary(SESSION_ID))
      baseline(manager, SESSION_ID, 30, { title: 'temporary' })
      assert.equal(manager.getListSnapshot().projectionsBySession[SESSION_ID]?.values.title, 'temporary')

      manager.handleSessionRemoved(SESSION_ID)
      await flushProjectionNotifications()

      assert.equal(manager.getListSnapshot().projectionsBySession[SESSION_ID], undefined)
    })

    test('dropping and re-retaining the same id preserves store continuity', async t => {
      const manager = new PatchedManager({})
      t.after(() => manager.dispose())
      manager.handleSessionAdded(ordinarySummary(SESSION_ID))
      baseline(manager, SESSION_ID, 40, { title: 'before removal' })
      const first = manager.get(SESSION_ID)
      const firstFace = first.projections.faceOf('title')
      manager.handleSessionRemoved(SESSION_ID)
      control(manager, SESSION_ID, 41, 'title', 'after removal')
      await flushProjectionNotifications()
      assert.equal(firstFace.getSnapshot(), 'after removal')

      await manager.drop(SESSION_ID, first)
      manager.handleSessionAdded(ordinarySummary(SESSION_ID))
      const second = manager.get(SESSION_ID)
      assert.notEqual(second, first, 'same-id re-retention must create a new Session instance')
      const secondFace = second.projections.faceOf('title')
      assert.equal(secondFace.getSnapshot(), 'after removal', 'the new Session must read the preserved projection store')
      control(manager, SESSION_ID, 42, 'title', 'after re-retention')
      await flushProjectionNotifications()
      assert.equal(secondFace.getSnapshot(), 'after re-retention')
    })

    test('unpatched removal separates the new store from the retained permission observer', async t => {
      const manager = new UnpatchedManager({})
      t.after(() => manager.dispose())
      manager.handleSessionAdded(ordinarySummary(SESSION_ID))
      const session = manager.get(SESSION_ID)
      const face = session.projections.faceOf('permissions')
      baseline(manager, SESSION_ID, 50, { permissions: permission('workspace-write') })
      await flushProjectionNotifications()
      assert.equal(readPermission(face), 'workspace-write')

      manager.handleSessionRemoved(SESSION_ID)
      baseline(manager, SESSION_ID, 60, { permissions: permission('danger-full-access') })
      await flushProjectionNotifications()

      assert.equal(manager.getListSnapshot().projectionsBySession[SESSION_ID]?.values.permissions?.currentValue, 'danger-full-access')
      assert.equal(readPermission(face), 'workspace-write', 'the unpatched retained observer remains attached to the removed store')
    })
  })
}
