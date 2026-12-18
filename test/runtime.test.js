import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import * as messenger from '../index.js'

const installDir = process.env.DSH_INSTALL_DIR
const channel = 'dsh-session-messenger'
const provider = 'messenger-test'
const model = 'scripted'

async function beforeTimeout(pending, message) {
  const timer = new AbortController()
  try {
    return await Promise.race([pending, delay(3_000, undefined, { signal: timer.signal }).then(() => { throw new Error(message) })])
  } finally {
    timer.abort()
  }
}

function latestPrompt(options) {
  return options.messages.findLast(message => message.role === 'user' && (
    message.source.kind === 'user' || message.source.channel === channel
  ))
}

function promptText(options) {
  return latestPrompt(options)?.content[0]?.text
}

function relays(session) {
  return session.ownEvents().filter(event => event.type === 'user/message' && event.data.source.channel === channel)
}

test('real DSH: local discovery, cross-workspace cold request and reply, native @, and busy queue', {
  skip: !installDir && 'Set DSH_INSTALL_DIR to run the DSH integration test.',
  timeout: 15_000,
}, async () => {
  const require = createRequire(join(installDir, 'package.json'))
  const load = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href)
  const { Context } = await load('cordis')
  const { LlmAdapter, createUserMessage } = await load('dsh-llm')
  const { setSandboxMode } = await load('dsh-sandbox-policy')
  const { setApprovalPolicy } = await load('dsh-user-approval')
  const sessionReference = await load('dsh-session-reference')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-session-messenger-test-')))
  const otherDir = join(root, 'other')
  const ctx = new Context()
  const handles = []
  const busy = Promise.withResolvers()
  const release = Promise.withResolvers()
  const replies = Promise.withResolvers()
  let callNumber = 0
  let restored = 0
  let targetId
  let controller

  function* tool(name, args) {
    yield { type: 'tool-call-delta', index: 0, id: `test-${++callNumber}`, name, argumentsDelta: JSON.stringify(args) }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }

  class ScriptedModel extends LlmAdapter {
    async *stream(options) {
      options.signal.throwIfAborted()
      const prompt = promptText(options)
      const last = options.messages.findLast(message => message.role === 'tool' || message === latestPrompt(options))
      const names = options.tools.map(entry => entry.name)
      assert.ok(names.includes('list_peer_sessions'))
      assert.ok(names.includes('send_session_message'))
      if (prompt === 'discover') {
        if (last.role !== 'tool') {
          yield* tool('list_peer_sessions', { query: 'peer-b' })
          return
        }
        if (last.isError) assert.fail(last.content[0].text)
        const { sessions } = JSON.parse(last.content[0].text)
        assert.deepEqual(sessions, [])
      } else if (prompt === 'request-body' && last.role !== 'tool') {
        yield* tool('send_session_message', { message: 'reply-body' })
        return
      } else if (prompt === 'reply-body') {
        replies.resolve()
      } else if (prompt === 'busy-b') {
        busy.resolve()
        await release.promise
      } else if (prompt === `send to ${targetId}` || prompt === `notify ${targetId}` || prompt === 'send to @测试会话') {
        if (last.role !== 'tool') {
          if (prompt === 'send to @测试会话') {
            assert.equal(options.messages.findLast(m => m.source.kind === 'session-reference').source.references[0].sessionId, targetId)
          }
          const request = prompt === `send to ${targetId}`
          const message = request ? 'request-body' : prompt.startsWith('notify') ? 'queued-notice' : 'ref-notice'
          yield* tool('send_session_message', { session_id: targetId, message, request_reply: request })
          return
        }
        assert.match(last.content[0].text, /已保存/)
      }
      if (last?.role === 'tool') assert.equal(last.isError ?? false, false, last.content[0]?.text)
      yield { type: 'text-delta', index: 0, text: 'model-finished' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const mount = async (name, config = {}) => {
    const module = await load(`dsh-${name}`)
    return ctx.plugin(module.default ?? module, config)
  }
  const ask = (agent, text) => agent.followup(createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text }],
  }))
  const create = async (id, cwd) => {
    const handle = await ctx.agents.create({ sessionId: id, agentOptions: { provider, model }, meta: { cwd } })
    handles.push(handle)
    return handle
  }

  try {
    await mkdir(otherDir)
    const failures = []
    ctx.on('agent/error', ({ error }) => { failures.push(error) })
    await mount('session-store')
    await mount('session-persistence-jsonl', { root: join(root, 'sessions') })
    await mount('session-data-persisted')
    await mount('session-projection')
    await mount('llm')
    await mount('agent')
    await mount('system-prompt')
    await mount('tools')
    await mount('tool-registry-native')
    await mount('agent-loop')
    await mount('user-approval')
    await mount('fs-local')
    await mount('working-directory', { defaultDirectory: root })
    await mount('sandbox-policy', { mode: 'workspace-write', workspaceRoot: root })
    await mount('storage')
    await mount('storage-json', { root: join(root, 'storage') })
    await mount('storage-domain', { backend: 'json' })
    await mount('workspace')
    await mount('session-query-sqlite', { path: ':memory:', openAt: 'never' })
    await mount('typert-registry')
    await mount('api-remote-access')
    await mount('api-gateway')
    await mount('agent-default-model', { provider, model })
    await mount('attachment-local', { dshHome: root })
    // No HTTP/file upload carrier is opened for this isolated test.
    ctx.provide('fileUploads', { registerAgentResolver: () => () => {} })
    controller = ctx.plugin((await load('dsh-api-session-controller')).default, {})
    await controller
    await ctx.plugin(sessionReference.default, {})
    ctx.on('agent/created', ({ agent, source }) => {
      if (agent.id === targetId && source === 'resume') restored++
    })
    ctx.llm.registerAdapter([provider], new ScriptedModel())
    await ctx.plugin(messenger)

    const A = await create('peer-a', root)
    const before = await create('peer-b', otherDir)
    targetId = before.agent.id
    const workspace = await ctx.workspaceRegistry.create(root)
    const otherWorkspace = await ctx.workspaceRegistry.create(otherDir)
    await workspace.attachSession(A.agent.id)
    await otherWorkspace.attachSession(targetId)
    setSandboxMode(A.agent.session, 'read-only')
    setSandboxMode(before.agent.session, 'danger-full-access')
    setApprovalPolicy(before.agent.session, 'never')
    // JSONL only materializes an empty session on the first write/flush.
    ask(before.agent, 'prepare-b')
    await before.agent.whenIdle()
    assert.equal(await ctx.sessions.flush(before.agent.session), true)
    await before.dispose()
    assert.equal(ctx.agents.get(targetId), undefined)

    ask(A.agent, 'discover')
    await A.agent.whenIdle()
    assert.equal(ctx.agents.get(targetId), undefined, 'list never wakes the other workspace')
    ask(A.agent, `send to ${targetId}`)
    try {
      await beforeTimeout(replies.promise, 'No reply arrived from B')
    } catch (error) {
      const relevant = ['tool/result', 'turn/end']
      const eventSummary = handles.map(({ agent }) => `${agent.id}: ${JSON.stringify(agent.session.ownEvents().filter(event => relevant.includes(event.type)).map(event => event.data))}`)
      throw new AggregateError([error, ...failures], `Reply did not arrive.\n${eventSummary.join('\n')}`)
    }
    const B = ctx.agents.get(targetId)
    await Promise.all([A.agent.whenIdle(), B.whenIdle()])
    assert.equal(restored, 1)
    assert.equal(ctx.sandboxPolicy.resolve({ session: A.agent.session }).mode, 'read-only')
    assert.equal(ctx.sandboxPolicy.resolve({ session: B.session }).mode, 'danger-full-access')
    assert.equal(ctx.approval.overrideOf(A.agent.session) ?? ctx.approval.config.policy, 'ask')
    assert.equal(ctx.approval.overrideOf(B.session), 'never')
    const [incoming] = relays(B.session)
    const [reply] = relays(A.agent.session)
    assert.equal(incoming.data.source.senderSessionId, A.agent.id)
    assert.equal(incoming.data.content[0].text, 'request-body')
    assert.equal(reply.data.source.senderSessionId, B.id)
    assert.equal(reply.data.source.inReplyTo, incoming.data.id)
    assert.equal(reply.data.content[0].text, 'reply-body')

    ask(B, 'busy-b')
    await beforeTimeout(busy.promise, 'B did not start its blocking prompt')
    ask(A.agent, `notify ${targetId}`)
    await A.agent.whenIdle()
    assert.equal(B.status, 'running')
    assert.equal(B.inbox.nextTurn.length, 1)
    assert.equal(B.inbox.nextTurn[0].content[0].text, 'queued-notice')
    assert.equal(relays(B.session).length, 1)
    release.resolve()
    await B.whenIdle()
    assert.equal(B.inbox.nextTurn.length, 0)
    assert.equal(relays(B.session)[1].data.content[0].text, 'queued-notice')
    assert.equal(relays(A.agent.session).length, 1)
    ask(A.agent, `send to ${sessionReference.formatSessionReferenceMention({ sessionId: B.id, label: '测试会话' })}`)
    await A.agent.whenIdle()
    await B.whenIdle()
    assert.equal(relays(B.session)[2].data.content[0].text, 'ref-notice')
    for (const agent of [A.agent, B]) {
      const failed = agent.session.ownEvents().filter(event => event.type === 'turn/end' && event.data.reason.kind !== 'completed')
      assert.deepEqual(failed, [])
    }
    assert.equal(await ctx.sessions.flush(B.session), true)
    const stored = await ctx.sessionData.open(B.id, { mode: 'read' })
    const events = await stored.readEvents()
    assert.equal(events.filter(event => event.type === 'user/message' && event.data.source.channel === channel).length, 3)
  } finally {
    release.resolve()
    try {
      await controller?.dispose()
      for (const handle of handles.reverse()) await handle.dispose()
      await ctx.fiber.dispose()
    } finally {
      assert.equal(dirname(root), await realpath(tmpdir()))
      assert.match(root, /dsh-session-messenger-test-[^/\\]+$/)
      await rm(root, { recursive: true, force: true })
    }
  }
})
