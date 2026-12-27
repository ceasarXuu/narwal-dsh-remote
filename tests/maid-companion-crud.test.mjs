import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createCompanion } from '../maid/host/companion.js'
import { mergeLegacyMemoryText, openMemory } from '../maid/host/memory.js'
import { openPersona, openStore } from '../maid/host/store.js'
import { invokeMaidCompanion } from '../maid-companion.js'

test('companion and invokeMaidCompanion support full Bot Todo and plain-text Memory CRUD', async t => {
  const root = await mkdtemp(join(tmpdir(), 'narwal-maid-crud-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = await openStore(root)
    const memory = await openMemory(root)
    const persona = await openPersona(root)
    const companion = createCompanion({
      main: 'session-main',
      store,
      memory,
      persona,
      avatar: { read: () => null, save: async () => {}, clear: async () => {} },
      profile: { read: () => ({ name: 'Narwal', version: null }), saveName: async name => ({ name, version: null }) },
      prepareConversation: async () => ({ sessionId: 'session-main' }),
      notebook: async () => {
        const state = store.read()
        return {
          notes: [...state.notes].reverse(),
          tasks: state.tasks.map(({ history, notices, ...task }) => ({
            ...task,
            latest: history?.at(-1)?.text || '',
          })).reverse(),
          notices: [],
          schedules: [],
          scheduleAvailable: false,
        }
      },
    })

    // Memory CRUD without topic (plain-text memory)
    const added = await invokeMaidCompanion(companion, 'addMaidMemory', {
      fact: '偏好简洁直接的回复，不要废话和重复按钮。',
    })
    assert.ok(added.id)
    assert.equal(added.fact, '偏好简洁直接的回复，不要废话和重复按钮。')
    assert.equal(added.topic, undefined)
    assert.equal(added.scope, undefined)

    // Written in clean v2 format (no "# " heading, no "范围：" line)
    const rawV2 = await readFile(join(root, 'memory', added.id + '.md'), 'utf8')
    assert.match(rawV2, /^来源：/)
    assert.doesNotMatch(rawV2, /^# /m)
    assert.doesNotMatch(rawV2, /^范围：/m)

    const listed = await invokeMaidCompanion(companion, 'getMaidMemory', { query: '简洁' })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, added.id)

    const updated = await invokeMaidCompanion(companion, 'updateMaidMemory', {
      id: added.id,
      fact: '只给结论和关键路径。',
    })
    assert.equal(updated.id, added.id)
    assert.equal(updated.fact, '只给结论和关键路径。')

    assert.equal(memory.recent(5).length, 1)
    assert.equal(memory.recent(5)[0].fact, '只给结论和关键路径。')

    const deletedMem = await invokeMaidCompanion(companion, 'deleteMaidMemory', { id: added.id })
    assert.deepEqual(deletedMem, { deleted: true })
    assert.equal((await invokeMaidCompanion(companion, 'getMaidMemory', { query: '' })).length, 0)
    assert.equal(memory.recent(5).length, 0)

    // Legacy v1 merge rules (all 4 cases) + rewrite to v2 on update
    assert.equal(
      mergeLegacyMemoryText('发布前必须先发插件。', '发版顺序', 'Narwal'),
      '[Narwal · 发版顺序] 发布前必须先发插件。',
    )
    assert.equal(
      mergeLegacyMemoryText('先给结论和关键数据。', '沟通偏好', '全局'),
      '沟通偏好：先给结论和关键数据。',
    )
    assert.equal(
      mergeLegacyMemoryText('Windows DSH 监听端口可能是 48317 或 48318。', 'Windows DSH 监听端口可能是 483', 'WIN-DEV-01'),
      '[WIN-DEV-01] Windows DSH 监听端口可能是 48317 或 48318。',
    )
    assert.equal(
      mergeLegacyMemoryText('周六上午习惯先看一周待办再安排出行。', '周六上午习惯先看一周待办', '全局'),
      '周六上午习惯先看一周待办再安排出行。',
    )

    const legacyId = '11111111-2222-3333-4444-555555555555'
    await writeFile(
      join(root, 'memory', legacyId + '.md'),
      '# 发版顺序\n范围：Narwal\n来源：手动添加\n更新：2026-12-20T00:00:00.000Z\n\n发布前先发插件。\n',
      'utf8',
    )
    const legacyRead = await memory.read(legacyId)
    assert.equal(legacyRead.fact, '[Narwal · 发版顺序] 发布前先发插件。')
    await memory.update({ id: legacyId, fact: legacyRead.fact })
    const migratedRaw = await readFile(join(root, 'memory', legacyId + '.md'), 'utf8')
    assert.doesNotMatch(migratedRaw, /^# /m)
    assert.doesNotMatch(migratedRaw, /^范围：/m)
    assert.match(migratedRaw, /\[Narwal · 发版顺序\] 发布前先发插件。/)
    await memory.forget(legacyId)

    // Todo CRUD (create, toggle status, edit & clear goal, delete)
    const todo = await invokeMaidCompanion(companion, 'upsertMaidTask', {
      title: '提交 0.0.6 审核',
      status: 'working',
      goal: '补传订阅截图',
    })
    assert.ok(todo.id.startsWith('todo-'))
    assert.equal(todo.kind, 'todo')
    assert.equal(todo.goal, '补传订阅截图')

    const doneTodo = await invokeMaidCompanion(companion, 'upsertMaidTask', {
      id: todo.id,
      title: '提交 0.0.6 审核',
      status: 'completed',
      goal: '',
    })
    assert.equal(doneTodo.id, todo.id)
    assert.equal(doneTodo.status, 'completed')
    assert.equal(doneTodo.goal, '')

    const nbAfterUpdate = await invokeMaidCompanion(companion, 'getMaidNotebook', {})
    assert.equal(nbAfterUpdate.tasks.length, 1)
    assert.equal(nbAfterUpdate.tasks[0].status, 'completed')
    assert.equal(nbAfterUpdate.tasks[0].goal, '')

    const delTodo = await invokeMaidCompanion(companion, 'deleteMaidTask', { id: todo.id })
    assert.deepEqual(delTodo, { deleted: true })
    assert.equal((await invokeMaidCompanion(companion, 'getMaidNotebook', {})).tasks.length, 0)

    // Deleting missing task maps InputError to narwal/maid-invalid-input
    await assert.rejects(
      () => invokeMaidCompanion(companion, 'deleteMaidTask', { id: 'missing-id' }),
      err => err.code === 'narwal/maid-invalid-input',
    )
})
