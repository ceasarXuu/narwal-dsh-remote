import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createCompanion } from '../maid/host/companion.js'
import { openMemory } from '../maid/host/memory.js'
import { openPersona, openStore } from '../maid/host/store.js'
import { invokeMaidCompanion } from '../maid-companion.js'

test('companion and invokeMaidCompanion support full Bot Todo and plain-text Memory CRUD', async () => {
  const root = await mkdtemp(join(tmpdir(), 'narwal-maid-crud-'))
  try {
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
    assert.ok(added.topic.length > 0)

    const listed = await invokeMaidCompanion(companion, 'getMaidMemory', { query: '简洁' })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, added.id)

    const updated = await invokeMaidCompanion(companion, 'updateMaidMemory', {
      id: added.id,
      fact: '只给结论和关键路径。',
    })
    assert.equal(updated.id, added.id)
    assert.equal(updated.fact, '只给结论和关键路径。')

    const deletedMem = await invokeMaidCompanion(companion, 'deleteMaidMemory', { id: added.id })
    assert.deepEqual(deletedMem, { deleted: true })
    assert.equal((await invokeMaidCompanion(companion, 'getMaidMemory', { query: '' })).length, 0)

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
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
