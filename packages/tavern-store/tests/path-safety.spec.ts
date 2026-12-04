import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { TavernStore, assertNewFileName, safeFileName } from '../src/store.js'
import type { GroupIR } from '@dsh-soulmojito/format'
import { importScript } from '../src/scripts.js'

function withRoot(fn: (root: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'tavern-path-safety-'))
    try {
      await fn(root)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}

const probeCard = (name: string): object => ({
  spec: 'chara_card_v2',
  specVersion: '2.0',
  data: { name, description: 'probe' },
})

describe('文件路径安全', () => {
  it('safeFileName 拒绝点段（含 trim 后的点段）', () => {
    expect(() => safeFileName('.')).toThrow("invalid file name '.'")
    expect(() => safeFileName('..')).toThrow("invalid file name '..'")
    expect(() => safeFileName(' .. ')).toThrow("invalid file name ' .. '")
    expect(() => safeFileName(' . ')).toThrow("invalid file name ' . '")
    // Empty names keep the legacy placeholder segment.
    expect(safeFileName('  ')).toBe('_unnamed')
  })

  it('safeFileName 仍按旧语义重写（读旧数据兼容）', () => {
    expect(safeFileName('a/b')).toBe('a_b')
    expect(safeFileName('a.')).toBe('a.')
    expect(safeFileName(' a ')).toBe('a')
    expect(safeFileName(`${'x'.repeat(120)}y`)).toBe('x'.repeat(120))
  })

  it('assertNewFileName 拒绝会被重写的名字（写路径不共享别名）', () => {
    expect(() => assertNewFileName('a/b', 'character name')).toThrow(/not a safe file name/)
    expect(() => assertNewFileName('a_b', 'character name')).not.toThrow()
    expect(() => assertNewFileName('a.', 'character name')).toThrow(/not a safe file name/)
    expect(() => assertNewFileName('a:b', 'character name')).toThrow(/not a safe file name/)
    expect(() => assertNewFileName('a\nb', 'character name')).toThrow(/not a safe file name/)
    expect(() => assertNewFileName(' a', 'character name')).toThrow(/not a safe file name/)
    expect(() => assertNewFileName('a ', 'character name')).toThrow(/not a safe file name/)
    expect(() => assertNewFileName(`${'x'.repeat(121)}`, 'character name')).toThrow(/not a safe file name/)
    expect(() => assertNewFileName('', 'character name')).toThrow(/not a safe file name/)
    expect(() => assertNewFileName('   ', 'character name')).toThrow(/not a safe file name/)
  })

  it('assertNewFileName 保留点段专属错误信息并原样返回合法名', () => {
    expect(() => assertNewFileName('.', 'character name')).toThrow("invalid file name '.'")
    expect(() => assertNewFileName('..', 'character name')).toThrow("invalid file name '..'")
    expect(assertNewFileName('a', 'character name')).toBe('a')
    expect(assertNewFileName('A B-c_d', 'character name')).toBe('A B-c_d')
    expect(assertNewFileName('x'.repeat(120), 'character name')).toBe('x'.repeat(120))
  })

  it('导入：会被重写的名字仍可导入，且不顶掉既有同名文件', withRoot(async (root) => {
    const store = await TavernStore.open(root)
    const first = await store.importCharacter(probeCard('a/b'))
    expect(first.fileName).toBe('a_b.json')
    // The store addresses entries by file stem; the display name stays verbatim.
    expect(await store.listCharacters()).toEqual(['a_b'])
    expect((await store.getCharacter('a/b'))?.card.data.name).toBe('a/b')
    expect(await readdir(path.join(root, 'characters'))).toEqual(['a_b.json'])

    // 'a_b' sanitises onto the first card's file; overwriting it would replace a
    // different entity, so the import is refused instead.
    await expect(store.importCharacter(probeCard('a_b'))).rejects.toThrow(/collides with existing entry/)
    expect(await store.listCharacters()).toEqual(['a_b'])
    expect(await readdir(path.join(root, 'characters'))).toEqual(['a_b.json'])
    expect((await store.getCharacter('a/b'))?.card.data.description).toBe('probe')
  }))

  it('重命名：新名字本身会被重写时拒绝（别名不得接管）', withRoot(async (root) => {
    const store = await TavernStore.open(root)
    await store.importCharacter(probeCard('Plain'))
    const rename = (name: string) => store.updateCharacter('Plain', { data: { name, firstMes: 'hi' } })
    await expect(rename('a/b')).rejects.toThrow(/not a safe file name/)
    await expect(rename('a.')).rejects.toThrow(/not a safe file name/)
    expect(await store.listCharacters()).toEqual(['Plain'])
    const renamed = await rename('Renamed')
    expect(renamed.card.data.name).toBe('Renamed')
    expect(await store.listCharacters()).toEqual(['Renamed'])
  }))

  it('群组：两个显示名映射到同一 stem 时，第二次写入被拒绝', withRoot(async (root) => {
    const store = await TavernStore.open(root)
    const group = (name: string): GroupIR => ({
      id: 'g1', name, members: [], allowSelfResponses: false,
      activationStrategy: 1, disabledMembers: [], chatId: '', chats: [], autoModeDelay: 3,
    })
    await store.putGroup(group('a/b'))
    await expect(store.putGroup(group('a_b'))).rejects.toThrow(/collides with existing entry 'a\/b'/)
    // Re-writing the same display name is still an overwrite.
    await store.putGroup(group('a/b'))
    expect(await store.listGroups()).toEqual(['a_b'])
  }))

  it('角色：名为 .. 的卡导入被拒绝且不落盘', withRoot(async (root) => {
    const store = await TavernStore.open(root)
    await expect(store.importCharacter(probeCard('..'))).rejects.toThrow("invalid file name '..'")
    expect(await store.listCharacters()).toEqual([])
    expect(await readdir(path.join(root, 'characters'))).toEqual([])
  }))

  it('角色：名为 . 的卡导入被拒绝且不落盘', withRoot(async (root) => {
    const store = await TavernStore.open(root)
    await expect(store.importCharacter(probeCard('.'))).rejects.toThrow("invalid file name '.'")
    expect(await store.listCharacters()).toEqual([])
    expect(await readdir(path.join(root, 'characters'))).toEqual([])
  }))

  it('角色：删除点段名字不会触碰数据根或聊天目录', withRoot(async (root) => {
    const sentinel = path.join(root, 'sentinel.txt')
    await writeFile(sentinel, 'keep')
    const store = await TavernStore.open(root)
    const chatCanary = path.join(root, 'chats', 'canary.jsonl')
    await writeFile(chatCanary, '{}')

    await expect(store.deleteCharacter('..')).rejects.toThrow("invalid file name '..'")
    await expect(store.deleteCharacter('.')).rejects.toThrow("invalid file name '.'")

    expect(await readFile(sentinel, 'utf8')).toBe('keep')
    expect(existsSync(root)).toBe(true)
    expect(existsSync(path.join(root, 'chats'))).toBe(true)
    expect(await readFile(chatCanary, 'utf8')).toBe('{}')
  }))

  it('剧本：点段名字不会把 script.json 写到数据根', withRoot(async (root) => {
    await expect(importScript(root, '..', 'hello')).rejects.toThrow("invalid script name '..'")
    await expect(importScript(root, '.', 'hello')).rejects.toThrow("invalid script name '.'")
    expect(existsSync(path.join(root, 'script.json'))).toBe(false)
    expect(existsSync(path.join(root, 'scripts'))).toBe(false)
  }))

  it('角色：普通名字仍可导入、列出与删除', withRoot(async (root) => {
    const store = await TavernStore.open(root)
    await store.importCharacter(probeCard('ExampleCard'))
    expect(await store.listCharacters()).toEqual(['ExampleCard'])
    expect((await store.getCharacter('ExampleCard'))?.card.data.description).toBe('probe')
    expect(await store.deleteCharacter('ExampleCard')).toBe(true)
    expect(await store.listCharacters()).toEqual([])
  }))
})
