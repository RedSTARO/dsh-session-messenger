import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

const CHANNEL = 'dsh-session-messenger'
const signal = () => new AbortController().signal

function fixture() {
  const agents = new Map()
  const sessions = new Map()
  const headers = new Map()
  const cachedTitles = new Map()
  const tools = new Map()
  const workspaces = []
  let cleanup
  const ctx = {
    agents: {
      get: id => agents.get(id),
      turnBoundaryOf: session => ({ openTurnStartSeq: session.openTurn }),
      withoutInitiator: fn => fn(),
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    workspaceRegistry: { archivedSessionIds: [], list: () => workspaces },
    sessions: { get: id => sessions.get(id), flush: async () => true },
    sessionProjections: {
      getProjections: session => ({ values: { title: session.title } }),
      getProjectionsFromCache: header => ({ values: { title: cachedTitles.get(header.id) } }),
    },
    sessionController: { resolveAgent: async () => ({ error: {} }) },
    sessionPersistence: { stat: async id => headers.has(id) ? { header: headers.get(id) } : undefined },
    effect(make) {
      const disposers = [...make()]
      cleanup = () => disposers.reverse().forEach(dispose => dispose())
    },
  }
  const workspace = (id) => {
    const members = []
    const w = {
      id,
      get sessionIds() { return members.map(header => header.id) },
      attach: session => members.push(session.header),
      getSessionHeaders: () => members,
    }
    workspaces.push(w)
    return w
  }
  const home = workspace('home')
  const open = (id, { group = home, origin, title = null, live = true, userText = 'user request' } = {}) => {
    const events = [{ type: 'turn/start' }]
    const session = {
      id, header: { id, origin }, openTurn: 0, title,
      eventAt: seq => events[seq],
      get seq() { return events.length },
      accept(message) { events.push({ type: 'user/message', data: message }) },
      start(text) {
        this.openTurn = events.length
        events.push({ type: 'turn/start' })
        this.accept({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      },
    }
    if (userText !== null) session.accept({ source: { kind: 'user' }, content: [{ type: 'text', text: userText }] })
    headers.set(id, session.header)
    group?.attach(session)
    const agent = {
      id, session, status: 'idle', inbox: { nextTurn: [] },
      model: { current: () => ({ provider: 'test', model: 'test' }) },
      followup(message) { this.inbox.nextTurn.push(message) },
    }
    if (live) {
      sessions.set(id, session)
      agents.set(id, agent)
    } else cachedTitles.set(id, title)
    return agent
  }
  function restore(agent) {
    agents.set(agent.id, agent)
    sessions.set(agent.id, agent.session)
    return { agent }
  }
  apply(ctx)
  return {
    ctx, home, open, workspace, restore, tools,
    close: () => cleanup(),
    list: (agent, args = {}, abort = signal()) => tools.get('list_peer_sessions').execute(args, { agent, signal: abort }),
    send: (agent, args, abort = signal()) => tools.get('send_session_message').execute(args, { agent, signal: abort }),
  }
}

test('discovery lists only workspace peers, searches titles and IDs, and paginates without restoring', async () => {
  const f = fixture()
  const a = f.open('sender')
  const b = f.open('peer-001', { title: '代码 Review' })
  b.status = 'running'
  f.open('peer-002', { title: '文档', live: false })
  f.open('side', { origin: 'side' })
  f.open('child', { origin: 'subagent' })
  f.open('archived')
  f.open('external', { group: f.workspace('external') })
  f.ctx.workspaceRegistry.archivedSessionIds.push('archived')
  f.ctx.sessionController.resolveAgent = () => assert.fail('discovery must not restore agents')
  assert.deepEqual(await f.list(a, { limit: 1 }), {
    sessions: [{ session_id: 'peer-001', title: '代码 Review', state: 'running' }], next_offset: 1,
  })
  const page2 = {
    sessions: [{ session_id: 'peer-002', title: '文档', state: 'inactive' }], next_offset: null,
  }
  assert.deepEqual(await f.list(a, { limit: 1, offset: 1 }), page2)
  assert.deepEqual(await f.list(a, { query: 'PEER-002' }), page2)
  assert.equal((await f.list(a, { query: 'review' })).sessions[0].session_id, b.id)
  assert.deepEqual(await f.list(a, { query: 'external' }), { sessions: [], next_offset: null })
  await assert.rejects(f.list(a, { limit: 51 }), /limit/)
})

test('accepts one attributable request and one reply without relaying the reply again', async () => {
  const f = fixture()
  const a = f.open('a')
  const b = f.open('b', { title: '收件会话' })
  const receipt = await f.send(a, { session_id: 'b', message: '  如何测试？\n', request_reply: true })
  const [request] = b.inbox.nextTurn
  assert.deepEqual(receipt, { session_id: 'b', session_title: '收件会话', message_id: request.id, status: 'queued', persistence: 'confirmed' })
  assert.deepEqual(request.source, {
    kind: 'agent-message', form: 'relay', senderSessionId: 'a', channel: CHANNEL, recipientSessionId: 'b', delivery: 'request',
  })
  assert.equal(request.content[0].text, '  如何测试？\n')
  assert.match(request.content[1].text, /来自会话 a/)
  b.session.accept(request)
  await assert.rejects(f.send(b, { message: 'bad', request_reply: true }), /不能再次请求/)
  const reply = await f.send(b, { message: '单独运行测试即可' })
  assert.equal(a.inbox.nextTurn[0].source.inReplyTo, request.id)
  assert.equal(a.inbox.nextTurn[0].id, reply.message_id)
  const copied = f.open('fork')
  copied.session.accept(request)
  await assert.rejects(f.send(copied, { message: 'not my message' }), /会话副本/)
  await assert.rejects(f.send(b, { message: 'duplicate' }), /一次|已经回复/)
  a.session.accept(a.inbox.nextTurn[0])
  await assert.rejects(f.send(a, { session_id: 'b', message: '谢谢' }), /没有请求回复/)
})

test('turns with multiple steered relays never guess the reply recipient', async () => {
  const f = fixture()
  const a = f.open('a')
  const b = f.open('b')
  const c = f.open('c')
  await f.send(a, { session_id: 'b', message: 'a', request_reply: true })
  await f.send(c, { session_id: 'b', message: 'c', request_reply: true })
  b.inbox.nextTurn.forEach(message => b.session.accept(message))
  await assert.rejects(f.send(b, { message: '不明确' }), /同时收到了多条/)
  assert.equal(a.inbox.nextTurn.length, 0)
  assert.equal(c.inbox.nextTurn.length, 0)
})

test('rejects self, archived, unknown and non-top-level targets without resuming them, and refuses guests', async () => {
  const f = fixture()
  const a = f.open('sender', { userText: '目标会话：child、side、hidden、unknown。' })
  f.open('child', { origin: 'subagent', live: false })
  f.open('side', { origin: 'side', live: false })
  f.open('hidden', { live: false })
  f.ctx.workspaceRegistry.archivedSessionIds.push('hidden')
  f.ctx.sessionController.resolveAgent = () => assert.fail('ineligible target was resolved')
  for (const [id, error] of [
    [a.id, /自己/], ['child', /子 Agent/], ['side', /侧边会话/], ['hidden', /已归档/], ['unknown', /找不到收件会话/],
  ]) {
    await assert.rejects(f.send(a, { session_id: id, message: 'hello' }), error)
  }
  await assert.rejects(f.list(f.open('unattached', { group: null })), /已登记的工作区/)
  a.session.accept({ source: { kind: 'user', principal: { kind: 'share-viewer' } } })
  await assert.rejects(f.list(a), /访客/)
  await assert.rejects(f.send(a, { session_id: 'hidden', message: 'hello' }), /访客/)
})

test('cross-workspace send requires the exact ID in current owner input; replies route back without another prompt', async () => {
  const f = fixture()
  const other = f.workspace('other')
  const a = f.open('sender', { userText: '不要把 session-actual-extra 或 session-actual.txt 当成目标。' })
  const b = f.open('session-actual', { group: other, userText: null })
  const c = f.open('session-unrelated', { group: other, live: false })
  f.ctx.sessionPersistence.stat = () => assert.fail('an unauthorized target was looked up')
  await assert.rejects(f.send(a, { session_id: b.id, message: b.id }), /当前工作区/)
  a.session.accept({ source: { kind: 'schedule' }, content: [{ type: 'text', text: b.id }] })
  await assert.rejects(f.send(a, { session_id: b.id, message: 'hello' }), /当前工作区/)
  await assert.rejects(f.send(a, { session_id: c.id, message: 'hello' }), /当前工作区/)
  a.session.accept({ source: { kind: 'user' }, content: [{ type: 'text', text: `请给会话「${b.id}」发消息。` }] })
  assert.deepEqual(await f.list(a, { query: b.id }), { sessions: [], next_offset: null })
  await f.send(a, { session_id: b.id, message: 'hello', request_reply: true })
  const [request] = b.inbox.nextTurn
  b.session.accept(request)
  await assert.rejects(f.send(b, { session_id: c.id, message: 'wrong recipient' }), /原发件会话/)
  const reply = await f.send(b, { message: 'reply' })
  assert.equal(reply.session_id, a.id)
  assert.equal(a.inbox.nextTurn[0].source.inReplyTo, request.id)
  a.session.start('新一轮，未指定 ID')
  await assert.rejects(f.send(a, { session_id: b.id, message: 'from old prompt' }), /当前工作区/)
})

test('accepts only an owner-attached native @ reference; by-ID sending also works without a workspace', async () => {
  const f = fixture()
  const target = f.open('session-other', { group: f.workspace('other') })
  const unattached = f.open('unattached', { group: null, userText: null })
  const reference = { source: { kind: 'session-reference', references: [{ sessionId: target.id }] }, content: [] }
  unattached.session.accept(reference)
  unattached.session.accept({ source: { kind: 'user' }, content: [{ type: 'text', text: '给 @目标 发消息' }] })
  await assert.rejects(f.send(unattached, { session_id: target.id, message: 'old ref' }), /当前工作区/)
  unattached.session.accept(reference)
  assert.equal((await f.send(unattached, { session_id: target.id, message: 'by reference' })).status, 'queued')
  unattached.session.start(`给 ${target.id} 发消息。`)
  assert.equal((await f.send(unattached, { session_id: target.id, message: 'by ID' })).status, 'queued')
  assert.equal(target.inbox.nextTurn.length, 2)
})

test('refuses invalid input or unavailable model with no inbox mutation', async () => {
  const f = fixture()
  const a = f.open('a')
  const b = f.open('b')
  const body = { session_id: 'b', message: 'hello' }
  await assert.rejects(f.send(a, { message: 'missing target' }), /指定收件会话/)
  for (const message of ['', '  ', 'x\0x', 'x'.repeat(8001), 2]) {
    await assert.rejects(f.send(a, { ...body, message }), /message/)
  }
  await assert.rejects(f.send(a, { ...body, request_reply: 1 }), /request_reply/)
  await assert.rejects(f.send(a, { ...body, sender_id: 'forged' }), /只允许这些字段/)
  b.model.current = () => undefined
  await assert.rejects(f.send(a, body), /没有模型/)
  assert.equal(b.inbox.nextTurn.length, 0)
})

test('resumes eligible cold targets, but rechecks archival and cancellation before enqueue', async () => {
  const f = fixture()
  const a = f.open('a')
  const b = f.open('b', { live: false })
  const c = f.open('c', { live: false })
  const d = f.open('d', { live: false })
  const archivedDuringLookup = f.open('archive-on-read', { live: false })
  const stat = f.ctx.sessionPersistence.stat
  f.ctx.sessionPersistence.stat = async (id) => {
    if (id === archivedDuringLookup.id) f.ctx.workspaceRegistry.archivedSessionIds.push(id)
    return stat(id)
  }
  f.ctx.sessionController.resolveAgent = () => assert.fail('archived target was resumed')
  await assert.rejects(f.send(a, { session_id: archivedDuringLookup.id, message: 'late' }), /已归档/)

  f.ctx.sessionController.resolveAgent = async id => f.restore(id === 'b' ? b : c)
  await f.send(a, { session_id: 'b', message: 'wake' })
  assert.equal(b.inbox.nextTurn[0].source.delivery, 'notice')
  f.ctx.sessionController.resolveAgent = async () => {
    f.ctx.workspaceRegistry.archivedSessionIds.push('c')
    return f.restore(c)
  }
  await assert.rejects(f.send(a, { session_id: 'c', message: 'late' }), /已归档/)
  assert.equal(c.inbox.nextTurn.length, 0)

  const enter = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.ctx.sessionController.resolveAgent = () => {
    enter.resolve()
    return release.promise
  }
  const abort = new AbortController()
  const pending = f.send(a, { session_id: 'd', message: 'cancelled' }, abort.signal)
  await enter.promise
  abort.abort(new Error('caller stopped'))
  await assert.rejects(pending, /caller stopped/)
  release.resolve(f.restore(d))
  assert.equal(d.inbox.nextTurn.length, 0)
})

test('does not retry or misreport after queue acceptance; limits pending relays and unregisters on unload', async () => {
  const f = fixture()
  const a = f.open('a')
  const b = f.open('b')
  const send = f.tools.get('send_session_message').execute
  f.ctx.sessions.flush = async () => { throw new Error('storage busy') }
  for (let i = 0; i < 12; i++) {
    assert.equal((await f.send(a, { session_id: 'b', message: `text ${i}` })).persistence, 'unconfirmed')
  }
  await assert.rejects(f.send(a, { session_id: 'b', message: 'too many' }), /消息过多/)
  assert.equal(b.inbox.nextTurn.length, 12)
  f.close()
  assert.equal(f.tools.size, 0)
  await assert.rejects(send({ session_id: 'b', message: 'late' }, { agent: a, signal: signal() }), /已停用/)
})
