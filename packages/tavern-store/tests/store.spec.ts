import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { promises as fsPromises } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ChatRevisionConflictError, DEFAULT_WORLD_INFO_SETTINGS, MemoryStore, TavernStore, VariableStore, isChatRevisionConflict, normalizeImPeers, normalizeMemoryEmbedding, worldInfoSettingsOf, writeAtomicText } from '../src/index.js'
import { decodeCharacterCard, encodeCharx, encodeCharacterCardPng, normalizeEntry, parseRegexScripts, stableDeepEqual } from '@dsh-soulmojito/format'
import type { WorldBookIR } from '@dsh-soulmojito/format'
import { syntheticCardPng, syntheticWorldRaw } from '../../tavern-format/tests/helpers/synthetic.js'

const fixturesDir = fileURLToPath(new URL('../../tavern-format/tests/fixtures', import.meta.url))

function withStore(fn: (store: TavernStore, dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tavern-store-'))
    try {
      await fn(await TavernStore.open(dir), dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}

const sampleCard = {
  spec: 'chara_card_v2',
  spec_version: '2.0',
  data: {
    name: 'Test Char', description: 'd', personality: 'p', scenario: 's', first_mes: 'hi',
    mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '',
    alternate_greetings: [], tags: [], creator: '', character_version: '', extensions: {},
  },
}

describe('TavernStore', () => {
  it('角色：JSON 导入 → 列表/读取/导出/删除', withStore(async (store) => {
    const { card } = await store.importCharacter(sampleCard)
    expect(card.data.name).toBe('Test Char')
    expect(await store.listCharacters()).toEqual(['Test Char'])
    const loaded = await store.getCharacter('Test Char')
    expect(loaded?.kind).toBe('json')
    expect(loaded?.card.data.firstMes).toBe('hi')
    const exported = await store.exportCharacter('Test Char')
    expect(JSON.parse(Buffer.from(exported).toString('utf8')).data.name).toBe('Test Char')
    expect(await store.deleteCharacter('Test Char')).toBe(true)
    expect(await store.listCharacters()).toEqual([])
  }))

  it('writeAtomic 对 Windows 瞬态 rename 占用（EPERM）做有界退避重试', withStore(async (store) => {
    // 背景：getState 的 readFile 与 updateState 的 rename 不互斥，Windows 上
    // rename 落到被打开的 state.json 上抛 EPERM（tavern-command 预热用例的
    // 间歇红）。此处确定性模拟：首次 rename 抛 EPERM，重试应成功且状态落盘。
    const rename = vi.spyOn(fsPromises, 'rename').mockImplementationOnce(async () => {
      const error = new Error('operation not permitted') as NodeJS.ErrnoException
      error.code = 'EPERM'
      throw error
    })
    try {
      await store.patchState({ activeCharacter: 'Retry Char' })
      expect(rename).toHaveBeenCalledTimes(2)
      expect((await store.getState()).activeCharacter).toBe('Retry Char')
    } finally {
      rename.mockRestore()
    }
  }))

  it('writeAtomic 失败时清理唯一 tmp 文件', withStore(async (_store, dir) => {
    const target = path.join(dir, 'atomic-cleanup.json')
    const rename = vi.spyOn(fsPromises, 'rename').mockRejectedValue(
      Object.assign(new Error('cross-device link'), { code: 'EXDEV' }),
    )
    try {
      await expect(writeAtomicText(target, 'payload')).rejects.toThrow('cross-device link')
    } finally {
      rename.mockRestore()
    }
    expect((await fsPromises.readdir(dir)).filter((entry) => entry.includes('.tmp'))).toEqual([])
  }))

  it('变更水位：资产写入推进、无写入稳定、聊天写入不参与', withStore(async (store) => {
    const initial = await store.storeRevision()
    expect(await store.storeRevision()).toBe(initial)
    await store.importWorldFile('Watermark Lore', {
      entries: {
        '0': {
          uid: 0, key: [], keysecondary: [], comment: 'watermark', content: 'lore',
          constant: true, selective: false, order: 100, position: 0, disable: false,
        },
      },
    })
    const afterWorld = await store.storeRevision()
    expect(afterWorld).not.toBe(initial)
    await store.importCharacter(sampleCard)
    const afterCharacter = await store.storeRevision()
    expect(afterCharacter).not.toBe(afterWorld)
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: {} }
    await store.createChat('Test Char', header, [])
    // 聊天有各自的 CAS revision 通道，不推资产水位（避免面板为聊天写入空转重取）
    expect(await store.storeRevision()).toBe(afterCharacter)
  }))

  it('角色：删除连同聊天目录移除', withStore(async (store, dir) => {
    await store.importCharacter(sampleCard)
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: {} }
    await store.createChat('Test Char', header, [
      { name: 'Test Char', is_user: false, is_system: false, send_date: 'now', mes: 'hello' },
    ])
    expect(await store.listChats('Test Char')).toHaveLength(1)
    expect(await store.deleteCharacter('Test Char')).toBe(true)
    expect(await store.listChats('Test Char')).toEqual([])
    const { existsSync } = await import('node:fs')
    expect(existsSync(path.join(dir, 'chats', 'Test Char'))).toBe(false)
    // 卡不存在时为 no-op，不误删
    expect(await store.deleteCharacter('Ghost')).toBe(false)
  }))

  it('角色：删除角色卡同时清掉它的卡级 regex 脚本', withStore(async (store) => {
    const card = (name: string, scriptName: string) => ({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name,
        extensions: {
          regex_scripts: [{ id: `${name}-script`, scriptName, findRegex: name, replaceString: '' }],
        },
      },
    })
    await store.importCharacter(card('Doomed Card', 'Doomed Strip'))
    await store.importCharacter(card('Kept Card', 'Kept Strip'))
    await store.importRegexScripts([{ id: 'global-script', scriptName: 'Global Strip', findRegex: 'global', replaceString: '' }])

    expect(await store.deleteCharacter('Doomed Card')).toBe(true)
    const state = await store.getState()
    expect(state.regexScripts.map((script) => script.scriptName).sort())
      .toEqual(['Global Strip', 'Kept Strip'])
    expect(Object.values(state.regexScriptOwners ?? {})).toEqual(['Kept Card'])

    // 同名新卡只带自己的脚本：被删卡的旧脚本不能借同名归属复活。
    await store.importCharacter(card('Doomed Card', 'Fresh Strip'))
    const reimported = await store.getState()
    expect(reimported.regexScripts.some((script) => script.scriptName === 'Doomed Strip')).toBe(false)
    expect(reimported.regexScripts.find((script) => script.scriptName === 'Fresh Strip')).toBeDefined()
    expect(reimported.regexScriptOwners?.['Doomed Card-script']).toBe('Doomed Card')
  }))

  it('regex：卡/预设文件缺失时剪掉遗留脚本，删除预设同时清掉其物化脚本', withStore(async (store, dir) => {
    const card = (name: string, scriptName: string) => ({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name,
        extensions: {
          regex_scripts: [{ id: `${name}-script`, scriptName, findRegex: name, replaceString: '' }],
        },
      },
    })
    await store.importCharacter(card('Ghost Owner', 'Ghost Script'))
    await store.importCharacter(card('Live Owner', 'Live Script'))
    await store.importPreset('Ghost Preset', {
      prompts: [],
      extensions: { regex_scripts: [{ id: 'ghost-preset-script', scriptName: 'Ghost Preset Script', findRegex: 'ghost', replaceString: '' }] },
    })
    await store.importPreset('Live Preset', {
      prompts: [],
      extensions: { regex_scripts: [{ id: 'preset-script', scriptName: 'Preset Script', findRegex: 'preset', replaceString: '' }] },
    })
    // 完成一次归属迁移，让后续 ensure 走「版本已最新」的常规路径。
    await store.ensureRegexScriptOwners()
    // 模拟旧版本删卡/删预设只删文件、state 里留下归属脚本的脏数据。
    await fsPromises.rm(path.join(dir, 'characters', 'Ghost Owner.json'), { force: true })
    await fsPromises.rm(path.join(dir, 'presets', 'Ghost Preset.json'), { force: true })

    await store.ensureRegexScriptOwners()
    const state = await store.getState()
    expect(state.regexScripts.map((script) => script.scriptName).sort()).toEqual(['Live Script', 'Preset Script'])
    expect(Object.values(state.regexScriptOwners ?? {})).toEqual(['Live Owner'])
    expect(Object.values(state.regexScriptPresetOwners ?? {})).toEqual(['Live Preset'])

    // 删除预设是物化脚本的生命周期终点：脚本与归属必须一起消失。
    await store.deletePreset('Live Preset')
    await store.ensureRegexScriptOwners()
    const deleted = await store.getState()
    expect(deleted.regexScripts.map((script) => script.scriptName)).not.toContain('Preset Script')
    expect(Object.values(deleted.regexScriptPresetOwners ?? {})).not.toContain('Live Preset')
  }))

  it('角色：PNG 原样导入（合成 ExampleCard），导出保留图像与卡数据', withStore(async (store) => {
    const png = syntheticCardPng()
    const { card } = await store.importCharacter(png)
    expect(card.data.name).toBe('ExampleCard')
    const out = await store.exportCharacter('ExampleCard')
    expect(Array.from(out.subarray(0, 8))).toEqual(Array.from(png.subarray(0, 8))) // 图像容器仍在
    expect((await store.getCharacter('ExampleCard'))?.card.data.name).toBe('ExampleCard')
  }))

  it('角色：按面板 IR 保存并保留原始 PNG 容器', withStore(async (store) => {
    const png = syntheticCardPng()
    const imported = await store.importCharacter(png)
    const saved = await store.updateCharacter('ExampleCard', {
      spec: imported.card.spec,
      specVersion: imported.card.specVersion,
      data: { ...imported.card.data, description: 'Edited from panel' },
    })
    expect(saved.kind).toBe('png')
    expect(saved.card.data.description).toBe('Edited from panel')
    const exported = await store.exportCharacter('ExampleCard')
    expect(Array.from(exported.subarray(0, 8))).toEqual(Array.from(png.subarray(0, 8)))
    expect(decodeCharacterCard(exported).data.description).toBe('Edited from panel')
  }))

  it('角色：CHARX 原样导入并保留 embeded assets', withStore(async (store) => {
    const card = decodeCharacterCard({
      ...sampleCard,
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: {
        ...sampleCard.data,
        assets: [{ type: 'icon', uri: 'embeded://assets/icon/main.png', name: 'main', ext: 'png' }],
      },
    })
    const icon = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const charx = encodeCharx(card, [{ path: 'assets/icon/main.png', data: icon }])
    const imported = await store.importCharacter(charx)
    expect(imported.fileName).toBe('Test Char.charx')
    expect((await store.getCharacter('Test Char'))?.kind).toBe('charx')
    expect(await store.exportCharacter('Test Char')).toEqual(charx)

    await store.importCharacter(sampleCard)
    expect((await store.getCharacter('Test Char'))?.kind).toBe('json')
    expect(await store.listCharacters()).toEqual(['Test Char'])
  }))

  it('角色：内嵌角色书自动物化为世界书并写回 extensions.world 链接', withStore(async (store) => {
    const card = {
      ...sampleCard,
      data: {
        ...sampleCard.data,
        character_book: {
          name: 'Carrier Lore',
          entries: [{ id: 0, keys: ['gate'], content: 'embedded lore', enabled: true, insertion_order: 100 }],
        },
      },
    }
    const { importedWorld, card: ir } = await store.importCharacter(card)
    expect(importedWorld).toBe('Carrier Lore')
    expect(await store.listWorlds()).toEqual(['Carrier Lore'])
    expect((await store.getWorld('Carrier Lore'))?.entries).toHaveLength(1)
    expect(ir.data.extensions['world']).toBe('Carrier Lore')
    // 落盘的卡重新读取后仍携带链接
    expect((await store.getCharacter('Test Char'))?.card.data.extensions['world']).toBe('Carrier Lore')
  }))

  it('角色：内嵌书物化沿用已有链接名并覆盖同名世界书（对齐 ST 覆盖语义）', withStore(async (store) => {
    await store.importWorldFile('Linked Lore', {
      entries: {
        '0': { uid: 0, key: [], keysecondary: [], comment: '', content: 'manual lore', constant: true, selective: false, order: 100, position: 0, disable: false },
      },
    })
    const card = {
      ...sampleCard,
      data: {
        ...sampleCard.data,
        character_book: {
          entries: [{ id: 0, keys: [], content: 'embedded lore', enabled: true, insertion_order: 100 }],
        },
        extensions: { world: 'Linked Lore' },
      },
    }
    const { importedWorld, card: ir } = await store.importCharacter(card)
    expect(importedWorld).toBe('Linked Lore')
    expect(ir.data.extensions['world']).toBe('Linked Lore')
    expect(await store.listWorlds()).toEqual(['Linked Lore'])
    expect((await store.getWorld('Linked Lore'))?.entries[0]?.content).toBe('embedded lore')
  }))

  it('角色：PNG 内嵌书物化后图像保留、链接写回 chunk', withStore(async (store) => {
    const png = syntheticCardPng()
    const base = decodeCharacterCard(png)
    const withBook = {
      ...base,
      data: {
        ...base.data,
        characterBook: {
          name: 'PNG Lore',
          entries: [{ id: 0, keys: ['k'], content: 'png lore', enabled: true, insertion_order: 100 }],
        },
        extensions: {},
      },
    }
    const { importedWorld } = await store.importCharacter(encodeCharacterCardPng(withBook, png))
    expect(importedWorld).toBe('PNG Lore')
    expect(await store.listWorlds()).toContain('PNG Lore')
    const exported = await store.exportCharacter('ExampleCard')
    expect(Array.from(exported.subarray(0, 8))).toEqual(Array.from(png.subarray(0, 8)))
    expect(decodeCharacterCard(exported).data.extensions['world']).toBe('PNG Lore')
    expect(decodeCharacterCard(exported).data.characterBook?.entries).toHaveLength(1)
  }))

  it('角色：卡内嵌 regex_scripts 物化为全局脚本，重名覆盖且非法跳过', withStore(async (store) => {
    const card = {
      ...sampleCard,
      data: {
        ...sampleCard.data,
        extensions: {
          regex_scripts: [
            { scriptName: 'Strip Thoughts', findRegex: '<think>[\\s\\S]*?</think>', replaceString: '', placement: [2], markdownOnly: true },
            { scriptName: 'Tame Input', findRegex: '你', replaceString: '您', placement: [1] },
          ],
        },
      },
    }
    const { importedRegex } = await store.importCharacter(card)
    expect(importedRegex).toBe(2)
    const state = await store.getState()
    expect(state.regexScripts.map((script) => script.scriptName)).toEqual(['Strip Thoughts', 'Tame Input'])
    expect(state.regexScripts[0]?.placement).toEqual([2])
    expect(state.regexScripts[0]?.markdownOnly).toBe(true)
    // 卡内脚本登记归属：只在「Test Char」的会话里生效。
    for (const script of state.regexScripts) {
      expect(state.regexScriptOwners?.[script.id]).toBe('Test Char')
    }

    // 重导入同名脚本覆盖，不产生重复
    await store.importCharacter({
      ...card,
      data: {
        ...card.data,
        extensions: { regex_scripts: [{ scriptName: 'Strip Thoughts', findRegex: '<think>.*?</think>', replaceString: '', placement: [2] }] },
      },
    })
    const updated = await store.getState()
    expect(updated.regexScripts).toHaveLength(2)
    expect(updated.regexScripts.find((script) => script.scriptName === 'Strip Thoughts')?.findRegex).toBe('<think>.*?</think>')

    // 非法脚本不阻断角色导入
    const broken = await store.importCharacter({
      ...sampleCard,
      data: { ...sampleCard.data, name: 'Broken Regex Char', extensions: { regex_scripts: [{ scriptName: 'Bad', findRegex: '' }] } },
    })
    expect(broken.importedRegex).toBe(0)
    expect((await store.getState()).regexScripts).toHaveLength(2)
  }))

  it('regex：从存量角色卡回填缺失脚本，跳过已存在与跨卡重名，非法条目单条忽略', withStore(async (store) => {
    const card = (name: string, regexScripts: unknown) => ({
      ...sampleCard,
      data: { ...sampleCard.data, name, extensions: { regex_scripts: regexScripts } },
    })
    await store.importCharacter(card('Backfill A', [
      { scriptName: 'Keep Global', findRegex: 'card version', replaceString: '' },
      { scriptName: 'Card Only', findRegex: 'only', replaceString: '' },
      { scriptName: 'Shared Across', findRegex: 'from a', replaceString: '' },
      { scriptName: 'Broken', findRegex: '' },
    ]))
    await store.importCharacter(card('Backfill B', {
      scripts: [
        { scriptName: 'Shared Across', findRegex: 'from b', replaceString: '' },
        { scriptName: 'New From B', findRegex: 'b', replaceString: '' },
      ],
    }))
    // 模拟旧版本导入的卡：全局表里没有卡内脚本，只有一条同名旧脚本。
    await store.patchState({
      regexScripts: parseRegexScripts([{ scriptName: 'Keep Global', findRegex: 'global version', replaceString: '' }]),
    })

    const result = await store.backfillRegexScriptsFromCharacters()
    expect(result).toEqual({ imported: 4, skipped: 1, invalid: 1, scanned: 2 })
    const state = await store.getState()
    expect(state.regexScripts.map((script) => script.scriptName))
      .toEqual(['Keep Global', 'Card Only', 'Shared Across', 'Shared Across', 'New From B'])
    // 同名脚本保持全局版本；跨卡重名各持一条实体，不再互相顶掉（识别修复）。
    expect(state.regexScripts.find((script) => script.scriptName === 'Keep Global')?.findRegex).toBe('global version')
    const shared = state.regexScripts.filter((script) => script.scriptName === 'Shared Across')
    expect(shared.map((script) => script.findRegex).sort()).toEqual(['from a', 'from b'])
    expect(new Set(shared.map((script) => state.regexScriptOwners?.[script.id]))).toEqual(new Set(['Backfill A', 'Backfill B']))

    // 幂等：再同步一次不再写入，全部有效条目都算跳过。
    expect(await store.backfillRegexScriptsFromCharacters())
      .toEqual({ imported: 0, skipped: 5, invalid: 1, scanned: 2 })
    expect((await store.getState()).regexScripts).toHaveLength(5)
  }))

  it('预设：导入时物化 extensions.regex_scripts，非法脚本不阻断预设落盘', withStore(async (store) => {
    const preset = {
      prompts: [],
      extensions: {
        regex_scripts: [
          { scriptName: 'Preset Strip', findRegex: '<bg>[\\s\\S]*?</bg>', replaceString: '', placement: [2] },
          { scriptName: 'Preset Tame', findRegex: '你', replaceString: '您', placement: [1] },
        ],
      },
    }
    expect(await store.importPreset('Import Preset', preset)).toEqual({ importedRegex: 2 })
    const state = await store.getState()
    expect(state.regexScripts.map((script) => script.scriptName)).toEqual(['Preset Strip', 'Preset Tame'])
    expect(state.regexScripts[0]?.placement).toEqual([2])
    for (const script of state.regexScripts) {
      expect(state.regexScriptPresetOwners?.[script.id]).toBe('Import Preset')
    }
    // 原始预设保留 extensions（导出时内嵌脚本不丢失）。
    expect(await store.getPreset('Import Preset')).toEqual(preset)

    // 非法脚本整批跳过，预设本身仍然保存。
    const broken = { prompts: [], extensions: { regex_scripts: [{ scriptName: 'Bad', findRegex: '' }] } }
    expect(await store.importPreset('Broken Preset', broken)).toEqual({ importedRegex: 0 })
    expect(await store.getPreset('Broken Preset')).toEqual(broken)
    expect((await store.getState()).regexScripts).toHaveLength(2)
  }))

  it('regex：从存量预设回填缺失脚本，跳过全局已有与跨预设重名，非法条目单条忽略', withStore(async (store) => {
    const preset = (regexScripts: unknown) => ({ prompts: [], extensions: { regex_scripts: regexScripts } })
    await store.putPreset('Backfill Preset A', preset([
      { scriptName: 'Keep Preset Global', findRegex: 'preset version', replaceString: '' },
      { scriptName: 'Preset Only', findRegex: 'only', replaceString: '' },
      { scriptName: 'Preset Shared', findRegex: 'from a', replaceString: '' },
      { scriptName: 'Broken Preset', findRegex: '' },
    ]))
    await store.putPreset('Backfill Preset B', preset({
      scripts: [
        { scriptName: 'Preset Shared', findRegex: 'from b', replaceString: '' },
        { scriptName: 'Preset From B', findRegex: 'b', replaceString: '' },
      ],
    }))
    // 模拟旧版本导入的预设：全局表里没有预设脚本，只有一条同名旧脚本。
    await store.patchState({
      regexScripts: parseRegexScripts([{ scriptName: 'Keep Preset Global', findRegex: 'global version', replaceString: '' }]),
    })

    expect(await store.backfillRegexScriptsFromPresets()).toEqual({ imported: 4, skipped: 1, invalid: 1, scanned: 2 })
    const state = await store.getState()
    expect(state.regexScripts.map((script) => script.scriptName))
      .toEqual(['Keep Preset Global', 'Preset Only', 'Preset Shared', 'Preset Shared', 'Preset From B'])
    // 同名脚本保持全局版本；跨预设重名各持一条实体（识别修复）。
    expect(state.regexScripts.find((script) => script.scriptName === 'Keep Preset Global')?.findRegex).toBe('global version')
    const shared = state.regexScripts.filter((script) => script.scriptName === 'Preset Shared')
    expect(shared.map((script) => script.findRegex).sort()).toEqual(['from a', 'from b'])
    // 回填的预设脚本登记预设归属，同名跨预设各自归属。
    expect(state.regexScriptPresetOwners?.[state.regexScripts.find((script) => script.scriptName === 'Preset Only')!.id])
      .toBe('Backfill Preset A')
    expect(new Set(shared.map((script) => state.regexScriptPresetOwners?.[script.id])))
      .toEqual(new Set(['Backfill Preset A', 'Backfill Preset B']))

    // 幂等：再同步一次不再写入，全部有效条目都算跳过。
    expect(await store.backfillRegexScriptsFromPresets())
      .toEqual({ imported: 0, skipped: 5, invalid: 1, scanned: 2 })
    expect((await store.getState()).regexScripts).toHaveLength(5)
  }))

  it('状态：importRegexScripts 按 scriptName 合并且保持既有顺序', withStore(async (store) => {
    await store.updateState(() => ({
      regexScripts: [{ id: 'a', scriptName: 'A', findRegex: 'a', replaceString: '', trimStrings: [], placement: [2], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: false, substituteRegex: false, minDepth: null, maxDepth: null }],
    }))
    const imported = await store.importRegexScripts([
      { scriptName: 'B', findRegex: 'b', replaceString: '' },
      { scriptName: 'A', findRegex: 'a2', replaceString: '' },
    ])
    expect(imported).toBe(2)
    const state = await store.getState()
    expect(state.regexScripts.map((script) => [script.scriptName, script.findRegex])).toEqual([['A', 'a2'], ['B', 'b']])
  }))

  it('regex：手动导入同名脚本会解除卡级与预设级归属', withStore(async (store) => {
    await store.updateState(() => ({
      regexScripts: parseRegexScripts([{ id: 'manual-override', scriptName: 'Owned Script', findRegex: 'owned', replaceString: '' }]),
      regexScriptOwners: { 'manual-override': 'Owner Card' },
      regexScriptPresetOwners: { 'manual-override': 'Owner Preset' },
    }))
    await store.importRegexScripts([{ id: 'manual-override', scriptName: 'Owned Script', findRegex: 'manual', replaceString: '' }])
    const state = await store.getState()
    expect(state.regexScripts.find((script) => script.id === 'manual-override')?.findRegex).toBe('manual')
    expect(state.regexScriptOwners?.['manual-override']).toBeUndefined()
    expect(state.regexScriptPresetOwners?.['manual-override']).toBeUndefined()
  }))

  it('regex：旧 state 缺归属表时从角色卡/预设各推断一次，之后不再重复扫描', withStore(async (store) => {
    await store.importCharacter({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name: 'Legacy Owner',
        extensions: {
          regex_scripts: [
            { scriptName: 'Legacy Card Script', findRegex: 'legacy', replaceString: '' },
          ],
        },
      },
    })
    await store.putPreset('Legacy Preset', {
      prompts: [],
      extensions: { regex_scripts: [{ scriptName: 'Legacy Preset Script', findRegex: 'preset', replaceString: '' }] },
    })
    const imported = await store.getState()
    const legacyId = imported.regexScripts[0]?.id
    expect(legacyId).toBeDefined()
    // 模拟旧版本 state.json：卡/预设脚本已物化，但两张归属表都没有。
    await store.updateState((state) => ({
      regexScripts: [
        ...state.regexScripts,
        ...parseRegexScripts([{ id: 'legacy-preset-script', scriptName: 'Legacy Preset Script', findRegex: 'preset', replaceString: '' }]),
      ],
      regexScriptOwners: undefined,
      regexScriptPresetOwners: undefined,
    }))
    expect((await store.getState()).regexScriptOwners).toBeUndefined()
    expect((await store.getState()).regexScriptPresetOwners).toBeUndefined()

    await store.ensureRegexScriptOwners()
    const migrated = await store.getState()
    expect(migrated.regexScriptOwners?.[legacyId!]).toBe('Legacy Owner')
    expect(migrated.regexScriptPresetOwners?.['legacy-preset-script']).toBe('Legacy Preset')
    // 字段存在后不再扫描：手动删掉归属不会被下一次 ensure 重新补回。
    await store.updateState((state) => {
      const owners = { ...(state.regexScriptOwners ?? {}) }
      delete owners[legacyId!]
      return { regexScriptOwners: owners }
    })
    await store.ensureRegexScriptOwners()
    expect((await store.getState()).regexScriptOwners?.[legacyId!]).toBeUndefined()
  }))

  it('regex：同名脚本跨卡各持一条，归属与内容互不覆盖', withStore(async (store) => {
    const card = (name: string, findRegex: string) => ({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name,
        extensions: { regex_scripts: [{ id: 'shared-id', scriptName: 'Shared Status', findRegex, replaceString: '' }] },
      },
    })
    await store.importCharacter(card('Collide A', 'from a'))
    await store.importCharacter(card('Collide B', 'from b'))
    let state = await store.getState()
    const shared = state.regexScripts.filter((script) => script.scriptName === 'Shared Status')
    expect(shared).toHaveLength(2)
    expect(shared.map((script) => script.findRegex).sort()).toEqual(['from a', 'from b'])
    expect(new Set(shared.map((script) => state.regexScriptOwners?.[script.id])))
      .toEqual(new Set(['Collide A', 'Collide B']))

    // 重导入 A 只更新 A 自己那条，B 的实体保持不变。
    await store.importCharacter(card('Collide A', 'from a v2'))
    state = await store.getState()
    const updated = state.regexScripts.filter((script) => script.scriptName === 'Shared Status')
    expect(updated).toHaveLength(2)
    expect(updated.find((script) => state.regexScriptOwners?.[script.id] === 'Collide A')?.findRegex).toBe('from a v2')
    expect(updated.find((script) => state.regexScriptOwners?.[script.id] === 'Collide B')?.findRegex).toBe('from b')
  }))

  it('regex：旧 state 的同名单归属被迁移拆成每个来源一条', withStore(async (store) => {
    const card = (name: string, findRegex: string) => ({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name,
        extensions: { regex_scripts: [{ id: 'collapsed-id', scriptName: 'Collapsed', findRegex, replaceString: '' }] },
      },
    })
    await store.importCharacter(card('Migrate A', 'from a'))
    await store.importCharacter(card('Migrate B', 'from b'))
    // 模拟旧版本：只剩 A 的实体与归属（B 的同名脚本被顶掉）。
    const before = await store.getState()
    const surviving = before.regexScripts.find((script) => before.regexScriptOwners?.[script.id] === 'Migrate A')!
    await store.updateState(() => ({
      regexScripts: [surviving],
      regexScriptOwners: { [surviving.id]: 'Migrate A' },
      regexScriptPresetOwners: {},
      regexOwnershipVersion: 1,
    }))

    await store.ensureRegexScriptOwners()
    const state = await store.getState()
    const collapsed = state.regexScripts.filter((script) => script.scriptName === 'Collapsed')
    expect(collapsed).toHaveLength(2)
    expect(collapsed.map((script) => script.findRegex).sort()).toEqual(['from a', 'from b'])
    expect(new Set(collapsed.map((script) => state.regexScriptOwners?.[script.id])))
      .toEqual(new Set(['Migrate A', 'Migrate B']))
    expect(state.regexOwnershipVersion).toBe(3)
  }))

  it('regex：v1 同名旧实体内容不同则不按名认领，各来源仍拿到自己的正文', withStore(async (store) => {
    const card = (name: string, id: string, body: string) => ({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name,
        extensions: { regex_scripts: [{ id, scriptName: 'Shared Panel', findRegex: '<Status>', replaceString: body }] },
      },
    })
    await store.importCharacter(card('Claim A', 'panel-a', 'body a'))
    await store.importCharacter(card('Claim B', 'panel-b', 'body b'))
    const imported = await store.getState()
    const lastBody = imported.regexScripts.find((script) => script.scriptName === 'Shared Panel'
      && imported.regexScriptOwners?.[script.id] === 'Claim B')!
    // 旧表按 scriptName 合并：只剩一条无归属实体，正文是最后导入的 B。
    await store.updateState(() => ({
      regexScripts: [{ ...lastBody, id: 'panel-b' }],
      regexScriptOwners: {},
      regexScriptPresetOwners: {},
      regexOwnershipVersion: 1,
    }))
    await store.ensureRegexScriptOwners()
    const state = await store.getState()
    const panels = state.regexScripts.filter((script) => script.scriptName === 'Shared Panel')
    expect(panels).toHaveLength(2)
    const byOwner = new Map(panels.map((script) => [state.regexScriptOwners?.[script.id], script.replaceString]))
    expect(byOwner.get('Claim A')).toBe('body a')
    expect(byOwner.get('Claim B')).toBe('body b')
  }))

  it('regex：v2 误认领的异来源正文在 v3 修复回本来源版本', withStore(async (store) => {
    const card = (name: string, id: string, body: string) => ({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name,
        extensions: { regex_scripts: [{ id, scriptName: 'Status Panel', findRegex: '<Status>', replaceString: body }] },
      },
    })
    await store.importCharacter(card('Repair A', 'status-a', 'body a'))
    await store.importCharacter(card('Repair B', 'status-b', 'body b'))
    const imported = await store.getState()
    const entryA = imported.regexScripts.find((script) => imported.regexScriptOwners?.[script.id] === 'Repair A')!
    const entryB = imported.regexScripts.find((script) => imported.regexScriptOwners?.[script.id] === 'Repair B')!
    // 模拟 v2 的按名认领：A 的实体内容变成 B 的正文，B 另有一条同内容实体。
    await store.updateState(() => ({
      regexScripts: imported.regexScripts.map((script) => script.id === entryA.id ? { ...script, replaceString: 'body b' } : script),
      regexOwnershipVersion: 2,
    }))
    await store.ensureRegexScriptOwners()
    const state = await store.getState()
    expect(state.regexOwnershipVersion).toBe(3)
    expect(state.regexScripts.find((script) => script.id === entryA.id)?.replaceString).toBe('body a')
    expect(state.regexScripts.find((script) => script.id === entryB.id)?.replaceString).toBe('body b')

    // 手改过的副本既不等于本来源也不等于别的来源：v3 不覆盖。
    await store.updateState((current) => ({
      regexScripts: current.regexScripts.map((script) => script.id === entryA.id ? { ...script, replaceString: 'hand edited' } : script),
      regexOwnershipVersion: 2,
    }))
    await store.ensureRegexScriptOwners()
    expect((await store.getState()).regexScripts.find((script) => script.id === entryA.id)?.replaceString).toBe('hand edited')
  }))

  it('regex：角色卡改名后脚本归属跟着新卡名', withStore(async (store) => {
    await store.importCharacter({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name: 'Old Owner',
        extensions: {
          regex_scripts: [{ id: 'rename-script', scriptName: 'Rename Script', findRegex: 'x', replaceString: '' }],
        },
      },
    })
    await store.updateCharacter('Old Owner', {
      spec: 'chara_card_v2',
      specVersion: '2.0',
      data: { ...sampleCard.data, name: 'New Owner', extensions: {} },
    })
    expect((await store.getState()).regexScriptOwners?.['rename-script']).toBe('New Owner')
  }))

  it('regex：面板全量替换会剪掉已删除脚本的归属', withStore(async (store) => {
    await store.importCharacter({
      ...sampleCard,
      data: {
        ...sampleCard.data,
        name: 'Prune Owner',
        extensions: {
          regex_scripts: [
            { id: 'keep-script', scriptName: 'Keep Script', findRegex: 'keep', replaceString: '' },
            { id: 'drop-script', scriptName: 'Drop Script', findRegex: 'drop', replaceString: '' },
          ],
        },
      },
    })
    await store.updateState(() => ({
      regexScriptPresetOwners: { 'keep-script': 'Keep Preset', 'drop-script': 'Drop Preset' },
    }))
    const before = await store.getState()
    expect(before.regexScriptOwners).toMatchObject({ 'keep-script': 'Prune Owner', 'drop-script': 'Prune Owner' })
    const kept = before.regexScripts.filter((script) => script.id === 'keep-script')
    const next = await store.replaceRegexScripts(kept)
    expect(next.regexScripts.map((script) => script.id)).toEqual(['keep-script'])
    expect(next.regexScriptOwners).toEqual({ 'keep-script': 'Prune Owner' })
    expect(next.regexScriptPresetOwners).toEqual({ 'keep-script': 'Keep Preset' })
  }))

  it('世界书：导入 → 读取 roundtrip → 删除', withStore(async (store) => {
    const raw = syntheticWorldRaw()
    const ir = await store.importWorldFile('ExampleWorld', raw)
    expect(ir.entries.length).toBeGreaterThan(3)
    const back = await store.getWorld('ExampleWorld')
    expect(back?.entries.length).toBe(ir.entries.length)
    expect(await store.listWorlds()).toEqual(['ExampleWorld'])
    await store.deleteWorld('ExampleWorld')
    expect(await store.listWorlds()).toEqual([])
  }))

  it('世界书/预设：导出返回原生 JSON', withStore(async (store) => {
    const raw = syntheticWorldRaw()
    await store.importWorldFile('ExampleWorld', raw)
    expect(JSON.parse(Buffer.from(await store.exportWorld('ExampleWorld')).toString('utf8')).entries).toBeTruthy()
    const preset = JSON.parse(readFileSync(`${fixturesDir}/preset-Default.json`, 'utf8'))
    await store.putPreset('Default', preset)
    expect(JSON.parse(Buffer.from(await store.exportPreset('Default')).toString('utf8')).prompts).toHaveLength(preset.prompts.length)
  }))

  it('预设：存取原样透传', withStore(async (store) => {
    const preset = JSON.parse(readFileSync(`${fixturesDir}/preset-Default.json`, 'utf8'))
    await store.putPreset('Default', preset)
    expect(await store.listPresets()).toEqual(['Default'])
    expect(stableDeepEqual(await store.getPreset('Default'), preset)).toBe(true)
  }))

  it('聊天：创建 → revision 安全保存 → 重命名/删除', withStore(async (store) => {
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: {} }
    const chatId = await store.createChat('Test Char', header)
    const initial = await store.getChatSnapshot('Test Char', chatId)
    expect(initial?.chat.messages).toEqual([])
    const messages = [
      { name: 'Test Char', is_user: false, is_system: false, send_date: 'now', mes: 'hello', swipe_id: 0, swipes: ['hello', 'hi'] },
      { name: 'User', is_user: true, is_system: false, send_date: 'now', mes: 'hey' },
    ]
    const savedRevision = await store.saveChat('Test Char', chatId, { header, messages }, initial?.revision)
    const reloaded = await store.getChatSnapshot('Test Char', chatId)
    expect(reloaded?.chat.messages[0]?.swipes).toEqual(['hello', 'hi'])
    expect(reloaded?.revision).toBe(savedRevision)
    await expect(store.saveChat('Test Char', chatId, { header, messages: [] }, initial?.revision))
      .rejects.toThrow('Chat changed in another tab')

    const renamedId = 'renamed.jsonl'
    await store.renameChat('Test Char', chatId, renamedId, savedRevision)
    expect(await store.getChat('Test Char', chatId)).toBeUndefined()
    expect((await store.getChat('Test Char', renamedId))?.messages).toEqual(messages)
    expect(await store.listChats('Test Char')).toEqual([renamedId])
    const renamed = await store.getChatSnapshot('Test Char', renamedId)
    expect(await store.deleteChat('Test Char', renamedId, renamed?.revision)).toBe(true)
    expect(await store.deleteChat('Test Char', renamedId)).toBe(false)
    expect(await store.listChats('Test Char')).toEqual([])
  }))

  it('状态：并发 update 不丢失不同 session 的绑定', withStore(async (store) => {
    await Promise.all([
      store.updateState((state) => ({
        sessionBindings: { ...state.sessionBindings, session_1: { character: 'A', chatId: 'a.jsonl' } },
      })),
      store.updateState((state) => ({
        sessionBindings: { ...state.sessionBindings, session_2: { character: 'B', chatId: 'b.jsonl' } },
      })),
    ])
    expect((await store.getState()).sessionBindings).toEqual({
      session_1: { architecture: 'st', character: 'A', chatId: 'a.jsonl' },
      session_2: { architecture: 'st', character: 'B', chatId: 'b.jsonl' },
    })
  }))

  it('聊天：拒绝路径穿越 id', withStore(async (store) => {
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: {} }
    await expect(store.getChat('Test Char', '../state.json')).rejects.toThrow('invalid chat id')
    await expect(store.saveChat('Test Char', '../state.json', { header, messages: [] })).rejects.toThrow('invalid chat id')
  }))
  it('状态：默认值 → patch 持久化', withStore(async (store) => {
    expect(await store.getState()).toEqual({
      activeWorlds: [], sessionBindings: {}, defaultArchitecture: 'agent-tavern', defaultContextMode: 'dsh-native',
      agentTavernPreloadAssets: false, agentTavernAllowGlobalWrites: false, worldFollowsCharacter: true,
      // 链接世界书的用户停用表（2026-10-23）：默认空表。
      disabledAutoWorlds: [],
      // 美化前端右栏自动展开（2026-10-20 用户需求）：默认关闭。
      frontendAutoOpen: false,
      // 卡脚本自动运行（2026-10-21 用户需求）：默认关闭，显式授权才执行。
      cardScriptsAutoRun: false,
      // 允许美化前端加载外部资源（2026-10-21 用户需求）：默认关闭，显式授权才放行。
      frontendAllowExternalResources: false,
      cardWorkbenchPresetEnabled: false, cardWorkbenchNativeAgentMode: false, agentNovelPresetEnabled: false,
      // 禁用投降（2026-10-14 用户需求；面板「游戏」分区开关）默认关闭。
      gamesDisableResign: false,
      // ST 能力补齐（2026-11-12）：快速回复、收藏、Agent 自动注入、世界书设置。
      quickReplies: [], quickRepliesEnabled: true, characterFavorites: [],
      agentContextInjection: false,
      worldInfoSettings: {
        recursive: true, scanDepth: 2, budgetPercent: 25, budgetCap: 0,
        maxRecursionSteps: 0, minActivations: 0, minActivationsDepthMax: 0,
        caseSensitive: false, matchWholeWords: false, useGroupScoring: false, includeNames: true,
      },
      modelSelections: {}, chats: {}, regexScripts: [], scriptGlobals: {},
      // Frontend character-scope overlay (2026-10-22): empty by default.
      characterVariables: {},
      // 美化前端 localStorage 持久层（2026-10-22）：默认空表。
      frontendStorage: {},
      // Mod 三层开关的前两层（提案 0015 §3.2）：双默认 false。
      modsEnabled: false, mods: { enabled: {} },
      // IM 通道（提案 0024 §4.3）：默认白名单且名单为空 = 拒绝所有人；群聊必须 @。
      // 绑定目标改为原生会话后不再有绑定模式；旧 state.json 缺字段按同一份默认补齐。
      imSettings: {
        groupRequireMention: true,
        privateMode: 'allowlist',
        privateAllow: [],
        groupMode: 'allowlist',
        groupAllow: [],
      },
      imPeers: {},
      // 会话主人与最近发言人（决策 2026-10-31-im-owner-designation）：默认空表。
      imSenders: {},
      imOwners: {},
      // 账号级主人（决策 2026-11-01-im-global-owner-and-commands）：默认空表。
      imAccountOwners: {},
    })
    await store.patchState({
      activeCharacter: 'ExampleCard',
      activeWorlds: ['ExampleWorld'],
      sessionBindings: { session_1: { character: 'ExampleCard', chatId: 'chat.jsonl' } },
    })
    const state = await store.getState()
    expect(state.activeCharacter).toBe('ExampleCard')
    expect(state.activeWorlds).toEqual(['ExampleWorld'])
    expect(state.sessionBindings.session_1).toEqual({ architecture: 'st', character: 'ExampleCard', chatId: 'chat.jsonl' })
  }))

  it('状态：世界书跟随角色卡开关默认开启，旧 state 文件缺字段补默认、显式 false 保留', withStore(async (store, dir) => {
    expect((await store.getState()).worldFollowsCharacter).toBe(true)
    // 旧版 state.json 没有该字段：归一化补默认 true，其余字段不受影响
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ activeWorlds: ['ExampleWorld'] }))
    expect((await store.getState()).worldFollowsCharacter).toBe(true)
    expect((await store.getState()).activeWorlds).toEqual(['ExampleWorld'])
    // 显式关闭持久化后重开仍保留
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ worldFollowsCharacter: false }))
    expect((await store.getState()).worldFollowsCharacter).toBe(false)
  }))

  it('状态：美化前端外部资源开关默认关闭、显式 true 保留', withStore(async (store, dir) => {
    expect((await store.getState()).frontendAllowExternalResources).toBe(false)
    // 设置页写盘后重开仍在：CSP 放宽开关属于显式授权，不能被归一化吞掉。
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ frontendAllowExternalResources: true }))
    expect((await store.getState()).frontendAllowExternalResources).toBe(true)
  }))

  it('状态：模型选择按 session 存取并随旧 state 文件补默认', withStore(async (store) => {
    await store.updateState((state) => ({
      modelSelections: { ...state.modelSelections, session_1: { provider: 'deepseek', model: 'deepseek-chat' } },
    }))
    await store.updateState((state) => ({
      modelSelections: { ...state.modelSelections, session_2: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' } },
    }))
    expect((await store.getState()).modelSelections).toEqual({
      session_1: { provider: 'deepseek', model: 'deepseek-chat' },
      session_2: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    })
  }))

  it('状态：Mod 开关双默认 false，旧 state 文件补默认、显式 true 保留、非 true 项过滤', withStore(async (store, dir) => {
    // 旧版 state.json 没有 mods 字段：两层开关都补默认关
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ activeWorlds: ['ExampleWorld'] }))
    expect(await store.getState()).toMatchObject({ modsEnabled: false, mods: { enabled: {} } })
    // 显式开启持久化保留；enabled 表里只保留显式 true 的项（手改容错）
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      modsEnabled: true,
      mods: { enabled: { 'dsh-soulmojito.asset-stats': true, 'ghost.mod': false, broken: 'yes' } },
    }))
    const state = await store.getState()
    expect(state.modsEnabled).toBe(true)
    expect(state.mods?.enabled).toEqual({ 'dsh-soulmojito.asset-stats': true })
  }))


  it('状态：压缩覆盖按字段归一，模型成对、比例独立', withStore(async (store, dir) => {
    await store.patchState({ compaction: { curatorProvider: 'siliconflow', curatorModel: 'zai-org/GLM-5.2' } })
    expect((await store.getState()).compaction).toEqual({ curatorProvider: 'siliconflow', curatorModel: 'zai-org/GLM-5.2' })
    // 持久化后重开（readState 归一化）保持不变。
    await store.patchState({ compaction: { curatorProvider: 'siliconflow', curatorModel: 'zai-org/GLM-5.2', usageThresholdRatio: 0.6 } })
    expect((await store.getState()).compaction).toEqual({
      curatorProvider: 'siliconflow', curatorModel: 'zai-org/GLM-5.2', usageThresholdRatio: 0.6,
    })
    // 比例可以单独存在；模型半空时只保留比例。
    await store.patchState({ compaction: { usageThresholdRatio: 0.55 } })
    expect((await store.getState()).compaction).toEqual({ usageThresholdRatio: 0.55 })
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      compaction: { curatorProvider: 'only-provider', usageThresholdRatio: 0.5 },
    }))
    expect((await store.getState()).compaction).toEqual({ usageThresholdRatio: 0.5 })
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      compaction: { curatorProvider: '  ', curatorModel: 'm' },
    }))
    expect((await store.getState()).compaction).toBeUndefined()
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      compaction: { usageThresholdRatio: 1.5 },
    }))
    expect((await store.getState()).compaction).toBeUndefined()
  }))

  it('状态：legacy binding 迁移为 ST，AgentTavern 缺 mode 迁移为 native', withStore(async (store, dir) => {
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      sessionBindings: {
        legacy: { character: 'A', chatId: 'a.jsonl' },
        agent: { architecture: 'agent-tavern', character: 'B', chatId: 'b.jsonl' },
        group: { architecture: 'agent-tavern', group: true, character: 'G', chatId: 'g.jsonl' },
        invalid: { architecture: 'agent-tavern', character: '' },
      },
    }))
    expect((await store.getState()).sessionBindings).toEqual({
      legacy: { architecture: 'st', character: 'A', chatId: 'a.jsonl' },
      agent: { architecture: 'agent-tavern', contextMode: 'dsh-native', character: 'B', chatId: 'b.jsonl' },
      group: { architecture: 'st', group: true, character: 'G', chatId: 'g.jsonl' },
    })
    expect((await store.getState()).agentTavernPreloadAssets).toBe(false)
  }))

  it('状态：card-workbench 绑定与来源聊天身份经归一化保留（提案 0013）', withStore(async (store, dir) => {
    await store.updateState((state) => ({
      sessionBindings: { ...state.sessionBindings, wb_1: { architecture: 'card-workbench', character: '', chatId: '', sourceCharacter: 'A', sourceChatId: 'a.jsonl', createdCard: 'Hero', title: 'Hero Draft' } },
    }))
    expect((await store.getState()).sessionBindings.wb_1).toEqual({
      architecture: 'card-workbench', character: '', chatId: '', sourceCharacter: 'A', sourceChatId: 'a.jsonl', targetCharacter: '', targetWorld: '', createdCard: 'Hero', title: 'Hero Draft',
    })
    // 手写 state 文件缺 character/chatId/source 字段时补空串，绝不降级为 st
    // （降级会让客户端把工作台会话误判成 ST 架构、强制接管 composer）；
    // 旧数据（无 source 字段）归一化为自由工作台身份；createdCard 缺失同样
    // 补空串 = 尚未出卡（出卡后会话改名的数据源，提案 0013 补充）。title 是
    // 用户侧边栏显式改的名：非空字符串保留，空串/缺失视为未改名（回落派生
    // 标签，不落 title 键）。
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      sessionBindings: {
        wb_2: { architecture: 'card-workbench' },
        wb_3: { architecture: 'card-workbench', character: '', chatId: '', sourceCharacter: 'B', sourceChatId: 'b.jsonl' },
        wb_4: { architecture: 'card-workbench', character: '', chatId: '', title: 'Kept Name' },
        wb_5: { architecture: 'card-workbench', character: '', chatId: '', title: '   ' },
      },
    }))
    const bindings = await store.getState().then((state) => state.sessionBindings)
    expect(bindings.wb_2).toEqual({
      architecture: 'card-workbench', character: '', chatId: '', sourceCharacter: '', sourceChatId: '', targetCharacter: '', targetWorld: '', createdCard: '',
    })
    expect(bindings.wb_3).toEqual({
      architecture: 'card-workbench', character: '', chatId: '', sourceCharacter: 'B', sourceChatId: 'b.jsonl', targetCharacter: '', targetWorld: '', createdCard: '',
    })
    expect(bindings.wb_4).toMatchObject({ title: 'Kept Name' })
    expect('title' in bindings.wb_5).toBe(false)
  }))

  it('memory：确定性检索、CAS 更新与软删除', withStore(async (_store, dir) => {
    const memory = await MemoryStore.open(path.join(dir, 'agent'))
    const created = await memory.put({
      scope: 'chat', scopeId: 'chat-1', kind: 'semantic', content: 'The silver key opens the west gate.',
      tags: ['gate', 'key'], importance: 0.8, confidence: 0.9, source: { kind: 'user', id: 'm1' },
    })
    const hits = await memory.search({ scope: 'chat', scopeId: 'chat-1', query: 'silver gate', limit: 5 })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.record.id).toBe(created.id)
    await expect(memory.put({
      id: created.id, scope: 'chat', scopeId: 'chat-1', kind: 'semantic', content: 'changed',
      source: { kind: 'user' },
    })).rejects.toMatchObject({ code: 'MEMORY_REVISION_CONFLICT' })
    const updated = await memory.put({
      id: created.id, scope: 'chat', scopeId: 'chat-1', kind: 'semantic', content: 'The silver key opens the north gate.',
      source: { kind: 'user' },
    }, created.revision)
    await memory.forget(updated.id, 'chat', 'chat-1', updated.revision)
    expect(await memory.read(updated.id, 'chat', 'chat-1')).toBeUndefined()
    expect((await memory.read(updated.id, 'chat', 'chat-1', true))?.deletedAt).toBeDefined()
  }))

  it('variables：作用域隔离、CAS 与原子 patch', withStore(async (_store, dir) => {
    const variables = await VariableStore.open(path.join(dir, 'agent'))
    const score = await variables.set('chat', 'chat-1', 'score', 1)
    expect((await variables.get('chat', 'chat-1', 'score'))?.value).toBe(1)
    await expect(variables.set('chat', 'chat-1', 'score', 2, 'stale'))
      .rejects.toMatchObject({ code: 'VARIABLE_REVISION_CONFLICT' })
    const next = await variables.set('chat', 'chat-1', 'score', 2, score.revision)
    const patched = await variables.patch('chat', 'chat-1', [
      { name: 'visited', value: true, expectedRevision: undefined },
      { name: 'label', value: 'north' },
    ])
    expect(patched.map((item) => item.name)).toEqual(['visited', 'label'])
    expect((await variables.list('chat', 'chat-1')).map((item) => item.name)).toEqual(['label', 'score', 'visited'])
    await variables.delete('chat', 'chat-1', 'score', next.revision)
    expect(await variables.get('chat', 'chat-1', 'score')).toBeUndefined()
    expect(await variables.get('character', 'chat-1', 'label')).toBeUndefined()
  }))

  it('variables：list 工具面封顶 100，listAll 全量（settle 基线/显示树不静默截断）', withStore(async (_store, dir) => {
    const variables = await VariableStore.open(path.join(dir, 'agent'))
    for (let index = 0; index < 130; index += 1) {
      await variables.set('chat', 'chat-cap', `var${String(index).padStart(3, '0')}`, index)
    }
    const listed = await variables.list('chat', 'chat-cap')
    expect(listed).toHaveLength(100)
    expect(listed[99]!.name).toBe('var099')
    const all = await variables.listAll('chat', 'chat-cap')
    expect(all).toHaveLength(130)
    expect(all.map((item) => item.name)).toEqual([...all.map((item) => item.name)].sort())
    expect(all[129]!.name).toBe('var129')
    // prefix 语义与 list 同源；显式更大 limit 仍被 MAX_LIST 钳住（工具面契约不变）。
    expect((await variables.listAll('chat', 'chat-cap', 'var12')).map((item) => item.name))
      .toEqual(['var120', 'var121', 'var122', 'var123', 'var124', 'var125', 'var126', 'var127', 'var128', 'var129'])
    expect(await variables.list('chat', 'chat-cap', '', 200)).toHaveLength(100)
  }))

  it('variables：非 ASCII（中文 MVU）变量名与点路径放行', withStore(async (_store, dir) => {
    const variables = await VariableStore.open(path.join(dir, 'agent'))
    await variables.set('chat', 'chat-1', '当前周期', 3)
    await variables.set('chat', 'chat-1', 'basic.好感度', { 等级: 5 })
    expect((await variables.get('chat', 'chat-1', '当前周期'))?.value).toBe(3)
    expect((await variables.list('chat', 'chat-1')).map((item) => item.name).sort())
      .toEqual(['basic.好感度', '当前周期'])
    // 非法名仍拒：空白、数字开头、标点、超 64 字符。
    await expect(variables.set('chat', 'chat-1', 'bad name', 1)).rejects.toThrow('invalid variable name')
    await expect(variables.set('chat', 'chat-1', '1abc', 1)).rejects.toThrow('invalid variable name')
    await expect(variables.set('chat', 'chat-1', '名字!', 1)).rejects.toThrow('invalid variable name')
    await expect(variables.set('chat', 'chat-1', 'a'.repeat(65), 1)).rejects.toThrow('invalid variable name')
  }))

  it('variables：turn 作用域整体 clear（turn 结束过期）', withStore(async (_store, dir) => {
    const variables = await VariableStore.open(path.join(dir, 'agent'))
    await variables.set('turn', 'session-1', 'step', 1)
    await variables.set('turn', 'session-1', 'mood', 'calm')
    await variables.set('turn', 'session-2', 'step', 2)
    expect(await variables.get('turn', 'session-1', 'step')).toBeDefined()
    await variables.clear('turn', 'session-1')
    expect(await variables.get('turn', 'session-1', 'step')).toBeUndefined()
    expect(await variables.get('turn', 'session-1', 'mood')).toBeUndefined()
    expect((await variables.get('turn', 'session-2', 'step'))?.value).toBe(2)
    await variables.clear('turn', 'missing')
  }))

  it('persona：存取', withStore(async (store) => {
    await store.putPersona({ name: 'Main', description: 'A traveler' })
    expect(await store.listPersonas()).toEqual(['Main'])
    expect((await store.getPersona('Main'))?.description).toBe('A traveler')
  }))

  it('persona：导入 PNG 提取内嵌描述并保存头像', withStore(async (store) => {
    const png = syntheticCardPng()
    const persona = await store.importPersonaPng(png, 'ExampleCard')
    expect(persona.name).toBe('ExampleCard')
    expect(persona.description.length).toBeGreaterThan(0)
    expect((await store.getPersonaAvatar('ExampleCard'))?.byteLength).toBe(png.byteLength)
    expect(await store.listPersonas()).toEqual(['ExampleCard'])
    expect(await store.deletePersona('ExampleCard')).toBe(true)
    expect(await store.getPersonaAvatar('ExampleCard')).toBeUndefined()
    expect(await store.deletePersona('ExampleCard')).toBe(false)
  }))

  it('persona：无内嵌卡的 PNG 退化为仅头像', withStore(async (store) => {
    const fake = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const persona = await store.importPersonaPng(fake, 'Plain')
    expect(persona.name).toBe('Plain')
    expect(persona.description).toBe('')
    expect((await store.getPersonaAvatar('Plain'))?.byteLength).toBe(fake.byteLength)
  }))

  it('群组：CRUD 与 ST 文件往返', withStore(async (store) => {
    await store.putGroup({
      id: 'g1', name: 'Party', members: ['A', 'B'], allowSelfResponses: false,
      activationStrategy: 2, disabledMembers: ['B'], chatId: '', chats: [], autoModeDelay: 3,
    })
    expect(await store.listGroups()).toEqual(['Party'])
    const loaded = await store.getGroup('Party')
    expect(loaded?.members).toEqual(['A', 'B'])
    expect(loaded?.activationStrategy).toBe(2)
    await store.deleteGroup('Party')
    expect(await store.getGroup('Party')).toBeUndefined()
  }))

  it('分支：截断复制并写 bookmark_link', withStore(async (store) => {
    const id = await store.createChat('Test Char', { user_name: 'unused', character_name: 'unused', chat_metadata: {} }, [
      { name: 'Test Char', is_user: false, is_system: false, send_date: 'a', mes: 'one' },
      { name: 'User', is_user: true, is_system: false, send_date: 'b', mes: 'two' },
      { name: 'Test Char', is_user: false, is_system: false, send_date: 'c', mes: 'three' },
    ])
    const first = await store.getChatSnapshot('Test Char', id)
    const branch = await store.branchChat('Test Char', id, 1, first?.revision, undefined, {
      agentTavernOrigin: {
        architecture: 'st',
        targetArchitecture: 'agent-tavern',
        sessionId: 'session-source',
      },
    })
    expect(branch.chatId).toBe(id.replace(/\.jsonl$/, '') + ' - branch 1.jsonl')
    expect(branch.chat.messages).toHaveLength(2)
    expect(branch.chat.messages[1]?.mes).toBe('two')
    expect(branch.chat.header.chat_metadata['bookmark_link']).toEqual({ character: 'Test Char', chatId: id, messageId: 1 })
    expect(branch.chat.header.chat_metadata['agentTavernOrigin']).toEqual({
      architecture: 'st', targetArchitecture: 'agent-tavern', sessionId: 'session-source',
    })
    // 第二个分支递增编号
    const second = await store.branchChat('Test Char', id, 0, first?.revision)
    expect(second.chatId).toContain('branch 2')
    // revision 冲突传播
    await expect(store.branchChat('Test Char', id, 0, 'stale')).rejects.toThrow()
    // 越界报错
    await expect(store.branchChat('Test Char', id, 99, first?.revision)).rejects.toThrow(/out of range/)
  }))

  it('会话世界书副本：put/get、rename/branch/fork 继承、delete 清理', withStore(async (store, dir) => {
    const { existsSync } = await import('node:fs')
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: {} }
    const chatId = await store.createChat('Test Char', header, [
      { name: 'Test Char', is_user: false, is_system: false, send_date: 'a', mes: 'one' },
      { name: 'User', is_user: true, is_system: false, send_date: 'b', mes: 'two' },
    ])
    const otherChatId = await store.createChat('Test Char', header)
    const book = (content: string): WorldBookIR => ({
      name: 'Linked Lore',
      entries: [normalizeEntry({ uid: 0, key: [], content, comment: 'note' })],
      extra: { source: 'test' },
    })

    expect(await store.getChatWorld('Test Char', chatId, 'Linked Lore')).toBeUndefined()
    await store.putChatWorld('Test Char', chatId, book('session lore'))
    const stored = await store.getChatWorld('Test Char', chatId, 'Linked Lore')
    expect(stored?.name).toBe('Linked Lore')
    expect(stored?.entries[0]?.content).toBe('session lore')
    expect(stored?.extra).toEqual({ source: 'test' })
    expect(await store.listChatWorlds('Test Char', chatId)).toEqual(['Linked Lore'])
    // 副本按聊天隔离：另一个聊天仍然只看到基础资产
    expect(await store.getChatWorld('Test Char', otherChatId, 'Linked Lore')).toBeUndefined()

    // rename 同步搬走副本
    const renamedId = 'renamed-worlds.jsonl'
    const beforeRename = await store.getChatSnapshot('Test Char', chatId)
    await store.renameChat('Test Char', chatId, renamedId, beforeRename?.revision)
    expect(await store.getChatWorld('Test Char', chatId, 'Linked Lore')).toBeUndefined()
    expect((await store.getChatWorld('Test Char', renamedId, 'Linked Lore'))?.entries[0]?.content).toBe('session lore')

    // branch / fork 继承副本
    const renamed = await store.getChatSnapshot('Test Char', renamedId)
    const branch = await store.branchChat('Test Char', renamedId, 0, renamed?.revision)
    expect((await store.getChatWorld('Test Char', branch.chatId, 'Linked Lore'))?.entries[0]?.content).toBe('session lore')
    const fork = await store.forkChat('Test Char', renamedId, { sessionId: 's-child', parentSessionId: 's-parent' })
    expect((await store.getChatWorld('Test Char', fork.chatId, 'Linked Lore'))?.entries[0]?.content).toBe('session lore')
    expect(await store.listChatWorlds('Test Char', fork.chatId)).toEqual(['Linked Lore'])

    // 损坏文件必须带路径显式报错，不静默回落基础世界书
    const brokenId = 'broken-worlds.jsonl'
    await store.createChat('Test Char', header)
    const brokenPath = path.join(dir, 'chats', 'Test Char', `${brokenId}.worlds.json`)
    await writeFile(brokenPath, '{ not json')
    await expect(store.getChatWorld('Test Char', brokenId, 'Linked Lore')).rejects.toThrow(/not valid JSON.*broken-worlds\.jsonl\.worlds\.json/)

    // delete 清理副本文件与索引
    const renamedSnapshot = await store.getChatSnapshot('Test Char', renamedId)
    expect(await store.deleteChat('Test Char', renamedId, renamedSnapshot?.revision)).toBe(true)
    expect(await store.listChatWorlds('Test Char', renamedId)).toEqual([])
    expect(existsSync(path.join(dir, 'chats', 'Test Char', `${renamedId}.worlds.json`))).toBe(false)
    // 删除不存在的世界书副本返回 false
    expect(await store.deleteChatWorld('Test Char', otherChatId, 'Linked Lore')).toBe(false)
  }))

  it('会话脚本树副本：透传 folder/未知字段、rename/branch/fork、deleteChat 清理两份副本', withStore(async (store, dir) => {
    const { existsSync } = await import('node:fs')
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: {} }
    const chatId = await store.createChat('Test Char', header, [
      { name: 'Test Char', is_user: false, is_system: false, send_date: 'a', mes: 'one' },
    ])
    const otherChatId = await store.createChat('Test Char', header)
    const trees = [
      {
        type: 'folder', id: 'folder-1', name: 'Zod', scripts: [
          { type: 'script', id: 'zod', name: '示例卡_zod', content: 'registerMvuSchema()', enabled: true, button: { enabled: true } },
        ],
      },
      {
        type: 'script', id: 'panel', name: 'GM', content: 'window.panel = true', enabled: true,
        info: 'hud', button: { enabled: false, buttons: [] }, unknownField: { keep: true },
      },
    ]

    expect(await store.getChatScripts('Test Char', chatId)).toBeUndefined()
    expect(await store.hasChatScripts('Test Char', chatId)).toBe(false)
    await store.putChatScripts('Test Char', chatId, trees)
    expect(await store.getChatScripts('Test Char', chatId)).toEqual(trees)
    expect(await store.hasChatScripts('Test Char', chatId)).toBe(true)
    // 副本按聊天隔离
    expect(await store.getChatScripts('Test Char', otherChatId)).toBeUndefined()

    // rename 同步搬走
    const renamedId = 'renamed-scripts.jsonl'
    const beforeRename = await store.getChatSnapshot('Test Char', chatId)
    await store.renameChat('Test Char', chatId, renamedId, beforeRename?.revision)
    expect(await store.getChatScripts('Test Char', chatId)).toBeUndefined()
    expect(await store.getChatScripts('Test Char', renamedId)).toEqual(trees)

    // branch / fork 继承
    const renamed = await store.getChatSnapshot('Test Char', renamedId)
    const branch = await store.branchChat('Test Char', renamedId, 0, renamed?.revision)
    expect(await store.getChatScripts('Test Char', branch.chatId)).toEqual(trees)
    const fork = await store.forkChat('Test Char', renamedId, { sessionId: 's-child', parentSessionId: 's-parent' })
    expect(await store.getChatScripts('Test Char', fork.chatId)).toEqual(trees)

    // 损坏 JSON / 节点形状错误都要带路径显式报错
    const brokenId = 'broken-scripts.jsonl'
    await store.createChat('Test Char', header)
    const brokenPath = path.join(dir, 'chats', 'Test Char', `${brokenId}.scripts.json`)
    await writeFile(brokenPath, '{ not json')
    await expect(store.getChatScripts('Test Char', brokenId)).rejects.toThrow(/not valid JSON.*broken-scripts\.jsonl\.scripts\.json/)
    await writeFile(brokenPath, JSON.stringify({ version: 1, scriptTrees: [1] }))
    await expect(store.getChatScripts('Test Char', brokenId)).rejects.toThrow(/node 0 must be an object.*broken-scripts\.jsonl\.scripts\.json/)
    await writeFile(brokenPath, JSON.stringify({ version: 1, scriptTrees: {} }))
    await expect(store.getChatScripts('Test Char', brokenId)).rejects.toThrow(/invalid shape/)

    // deleteChat 在队列内同时清掉 worlds 与 scripts 副本
    await store.putChatWorld('Test Char', renamedId, { name: 'Linked Lore', entries: [] })
    const beforeDelete = await store.getChatSnapshot('Test Char', renamedId)
    expect(await store.deleteChat('Test Char', renamedId, beforeDelete?.revision)).toBe(true)
    expect(existsSync(path.join(dir, 'chats', 'Test Char', `${renamedId}.scripts.json`))).toBe(false)
    expect(existsSync(path.join(dir, 'chats', 'Test Char', `${renamedId}.worlds.json`))).toBe(false)
    expect(await store.getChatScripts('Test Char', renamedId)).toBeUndefined()
    // 删除不存在的脚本副本返回 false
    expect(await store.deleteChatScripts('Test Char', otherChatId)).toBe(false)
  }))

  it('会话正则覆盖层：读写、旧文件兼容、非法 scope/形状拒绝', withStore(async (store, dir) => {
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: {} }
    const chatId = await store.createChat('Regex Overlay', header)
    const scripts = {
      id: 'session-1', scriptName: 'Session Strip', findRegex: 'bad', replaceString: 'good', trimStrings: [],
      placement: [2], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: false,
      substituteRegex: false, minDepth: null, maxDepth: null,
    }
    const regexScripts = { global: [scripts], character: [] }
    const saved = await store.putChatJsrOverlay('Regex Overlay', chatId, (current) => ({
      version: 1,
      scriptTrees: current?.scriptTrees ?? [],
      regexScripts,
    }))
    expect(saved.regexScripts).toEqual(regexScripts)
    expect((await store.getChatJsrOverlay('Regex Overlay', chatId))?.regexScripts).toEqual(regexScripts)

    // Script-tree writes must not drop the regex overlay in the same file.
    await store.putChatScripts('Regex Overlay', chatId, [])
    expect((await store.getChatJsrOverlay('Regex Overlay', chatId))?.regexScripts).toEqual(regexScripts)

    // Files written before the overlay existed stay readable.
    const legacyId = 'legacy-regex.jsonl'
    await store.createChat('Regex Overlay', header)
    const legacyPath = path.join(dir, 'chats', 'Regex Overlay', `${legacyId}.scripts.json`)
    await writeFile(legacyPath, JSON.stringify({ version: 1, scriptTrees: [] }))
    expect((await store.getChatJsrOverlay('Regex Overlay', legacyId))?.regexScripts).toBeUndefined()

    // Unknown scopes and non-object entries fail loudly with the file path.
    await expect(store.putChatJsrOverlay('Regex Overlay', chatId, () => ({
      version: 1,
      scriptTrees: [],
      regexScripts: { bogus: [] },
    } as unknown as import('../src/index.js').ChatScriptsFile))).rejects.toThrow(/unsupported scope 'bogus'/)
    await expect(store.putChatJsrOverlay('Regex Overlay', chatId, () => ({
      version: 1,
      scriptTrees: [],
      regexScripts: { global: 'nope' },
    } as unknown as import('../src/index.js').ChatScriptsFile))).rejects.toThrow(/regexScripts\.global must be an array/)
    await expect(store.putChatJsrOverlay('Regex Overlay', chatId, () => ({
      version: 1,
      scriptTrees: [],
      regexScripts: { global: [1] },
    } as unknown as import('../src/index.js').ChatScriptsFile))).rejects.toThrow(/regexScripts\.global\[0\] must be an object/)
    const brokenId = 'broken-regex.jsonl'
    await store.createChat('Regex Overlay', header)
    const brokenPath = path.join(dir, 'chats', 'Regex Overlay', `${brokenId}.scripts.json`)
    await writeFile(brokenPath, JSON.stringify({ version: 1, scriptTrees: [], regexScripts: { global: {} } }))
    await expect(store.getChatJsrOverlay('Regex Overlay', brokenId)).rejects.toThrow(/regexScripts\.global must be an array.*broken-regex\.jsonl\.scripts\.json/)
  }))

  it('状态：cardScriptsAutoRun 默认关闭，仅显式 true 生效', withStore(async (store, dir) => {
    expect((await store.getState()).cardScriptsAutoRun).toBe(false)
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ cardScriptsAutoRun: true }))
    expect((await store.getState()).cardScriptsAutoRun).toBe(true)
    // 非布尔值不升级：安全开关只认显式 true。
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ cardScriptsAutoRun: 'yes' }))
    expect((await store.getState()).cardScriptsAutoRun).toBe(false)
  }))

  it('状态：regex/脚本变量随旧 state 补默认，已下线管线字段丢弃', withStore(async (store, dir) => {
    let state = await store.getState()
    expect(state.regexScripts).toEqual([])
    expect(state.scriptGlobals).toEqual({})
    await store.patchState({
      regexScripts: [{ id: 'r1', scriptName: 'strip', findRegex: 'x', replaceString: 'y', trimStrings: [], placement: [2], disabled: false, markdownOnly: false, promptOnly: false, runOnEdit: false, substituteRegex: false, minDepth: null, maxDepth: null }],
      scriptGlobals: { mood: 'calm' },
    })
    state = await store.getState()
    expect(state.regexScripts[0]?.scriptName).toBe('strip')
    expect(state.scriptGlobals['mood']).toBe('calm')
    // 旧 state.json 的 text-completion 管线残留（Kobold 端点/密钥）读取时丢弃。
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      pipelineMode: 'text',
      textCompletion: { endpoint: 'http://127.0.0.1:5001', apiKey: 'secret', streaming: true },
      scriptGlobals: { mood: 'calm' },
    }))
    state = await store.getState()
    expect((state as Record<string, unknown>).pipelineMode).toBeUndefined()
    expect((state as Record<string, unknown>).textCompletion).toBeUndefined()
    expect(state.scriptGlobals['mood']).toBe('calm')
  }))
})

/* ------- 快速回复 / 收藏 / Agent 注入 / 世界书设置（契约 2026-11-12） ------- */

describe('quick replies, favorites and world info settings', () => {
  it('旧 state.json 零迁移：新键按默认补齐，既有键不动', withStore(async (store, dir) => {
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ activeWorlds: ['ExampleWorld'] }))
    const state = await store.getState()
    expect(state.quickReplies).toEqual([])
    expect(state.quickRepliesEnabled).toBe(true)
    expect(state.characterFavorites).toEqual([])
    expect(state.agentContextInjection).toBe(false)
    expect(state.worldInfoSettings).toEqual(DEFAULT_WORLD_INFO_SETTINGS)
    expect(state.activeWorlds).toEqual(['ExampleWorld'])
  }))

  it('快速回复：写回读一致；缺名/坏行归一时丢弃，重复 id 保留首个', withStore(async (store, dir) => {
    const saved = await store.patchState({
      quickReplies: [
        { id: 'set-a', name: 'Greeting', enabled: true, isGlobal: true, commands: ['/echo hi', '   ', '/send "hello"'] },
        { id: 'set-b', name: 'Automation', enabled: true, isGlobal: false, automationId: 'wi-42', commands: ['/trigger'] },
      ],
      quickRepliesEnabled: false,
    })
    expect(saved.quickReplies).toEqual([
      { id: 'set-a', name: 'Greeting', enabled: true, isGlobal: true, commands: ['/echo hi', '/send "hello"'] },
      { id: 'set-b', name: 'Automation', enabled: true, isGlobal: false, automationId: 'wi-42', commands: ['/trigger'] },
    ])
    expect(saved.quickRepliesEnabled).toBe(false)
    expect((await store.getState()).quickReplies).toHaveLength(2)

    // 手改 state.json：缺名丢、缺 id 由名派生、非布尔开关回落 false、空
    // automationId 等价缺省、重复 id 只留首个。
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      quickReplies: [
        { name: '   ', enabled: true, commands: ['/echo dropped'] },
        { name: 'Derived', enabled: 'yes', isGlobal: 1, commands: ['/echo a', 42] },
        { id: 'dup', name: 'First', commands: [] },
        { id: 'dup', name: 'Second', commands: ['/echo ignored'] },
        { id: 'auto', name: 'Auto', enabled: true, automationId: '  ', commands: ['/echo b'] },
      ],
    }))
    expect((await store.getState()).quickReplies).toEqual([
      { id: 'qr-Derived', name: 'Derived', enabled: false, isGlobal: false, commands: ['/echo a'] },
      { id: 'dup', name: 'First', enabled: false, isGlobal: false, commands: [] },
      { id: 'auto', name: 'Auto', enabled: true, isGlobal: false, commands: ['/echo b'] },
    ])
    // 非数组按空表（function 安全：不因手改让整个 state 读取失败）。
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ quickReplies: { nope: true } }))
    expect((await store.getState()).quickReplies).toEqual([])
  }))

  it('角色收藏：去空白去重并保留用户顺序', withStore(async (store) => {
    const saved = await store.patchState({ characterFavorites: ['B', ' A ', 'B', '', 'C'] })
    expect(saved.characterFavorites).toEqual(['B', 'A', 'C'])
    expect((await store.getState()).characterFavorites).toEqual(['B', 'A', 'C'])
  }))

  it('agentContextInjection 默认关闭，仅显式 true 生效', withStore(async (store, dir) => {
    expect((await store.getState()).agentContextInjection).toBe(false)
    expect((await store.patchState({ agentContextInjection: true })).agentContextInjection).toBe(true)
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ agentContextInjection: 'yes' }))
    expect((await store.getState()).agentContextInjection).toBe(false)
  }))

  it('世界书设置：partial 合并默认、数值夹取、废值只影响自己那一个键', withStore(async (store, dir) => {
    const saved = await store.patchState({ worldInfoSettings: { scanDepth: 12, recursive: false } })
    expect(saved.worldInfoSettings).toEqual({ ...DEFAULT_WORLD_INFO_SETTINGS, scanDepth: 12, recursive: false })
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({
      worldInfoSettings: { budgetPercent: 250, budgetCap: -5, caseSensitive: 'yes', includeNames: false, scanDepth: 'deep' },
    }))
    const merged = worldInfoSettingsOf(await store.getState())
    expect(merged.budgetPercent).toBe(100)
    expect(merged.budgetCap).toBe(0)
    expect(merged.caseSensitive).toBe(false)
    expect(merged.includeNames).toBe(false)
    expect(merged.scanDepth).toBe(DEFAULT_WORLD_INFO_SETTINGS.scanDepth)
    expect(merged.recursive).toBe(DEFAULT_WORLD_INFO_SETTINGS.recursive)
  }))
})

/* ------------- memoryEmbedding 判别联合（提案 0017 本地 ONNX 形态） ------------- */

describe('normalizeMemoryEmbedding provider union', () => {
  it('legacy endpoint shape stays valid without provider field', () => {
    const config = normalizeMemoryEmbedding({
      baseURL: 'https://api.example.com/v1/',
      apiKeyEnv: 'MY_KEY',
      model: 'text-embedding-3-small',
    })
    expect(config).toEqual({
      baseURL: 'https://api.example.com/v1',
      apiKeyEnv: 'MY_KEY',
      model: 'text-embedding-3-small',
    })
  })

  it("provider 'openai' is accepted as explicit endpoint form", () => {
    const config = normalizeMemoryEmbedding({ provider: 'openai', baseURL: 'http://x/v1', apiKeyEnv: '', model: 'm' })
    expect(config?.provider).toBeUndefined()
    expect(config?.baseURL).toBe('http://x/v1')
  })

  it("provider 'local' requires non-empty modelDir", () => {
    expect(normalizeMemoryEmbedding({ provider: 'local', modelDir: '' })).toBeUndefined()
    expect(normalizeMemoryEmbedding({ provider: 'local' })).toBeUndefined()
    expect(normalizeMemoryEmbedding({ provider: 'local', modelDir: 'a\0b' })).toBeUndefined()
    expect(normalizeMemoryEmbedding({ provider: 'local', modelDir: 'x'.repeat(1025) })).toBeUndefined()
  })

  it("provider 'local' keeps pooling/dims/batchSize and drops unknown pooling", () => {
    const config = normalizeMemoryEmbedding({
      provider: 'local', modelDir: 'D:\models\bge', pooling: 'mean', dims: 512, batchSize: 8,
    })
    expect(config).toEqual({ provider: 'local', modelDir: 'D:\models\bge', pooling: 'mean', dims: 512, batchSize: 8 })
    const defaulted = normalizeMemoryEmbedding({ provider: 'local', modelDir: 'D:\models\bge', pooling: 'max' })
    expect(defaulted).toEqual({ provider: 'local', modelDir: 'D:\models\bge' })
  })

  it("provider 'local' keeps valid precision and drops unknown values（2026-10-13 量化精度）", () => {
    for (const precision of ['auto', 'fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4', 'q4f16', 'q2', 'q2f16', 'q1', 'q1f16'] as const) {
      expect(normalizeMemoryEmbedding({ provider: 'local', modelDir: '/m', precision })).toEqual({ provider: 'local', modelDir: '/m', precision })
    }
    // 手改 state.json 的废值静默丢弃（回落 auto），bnb4 不在可选面（bitsandbytes
    // JIT 量化不是文件加载路径）。
    expect(normalizeMemoryEmbedding({ provider: 'local', modelDir: '/m', precision: 'bnb4' })).toEqual({ provider: 'local', modelDir: '/m' })
    expect(normalizeMemoryEmbedding({ provider: 'local', modelDir: '/m', precision: 'int4' })).toEqual({ provider: 'local', modelDir: '/m' })
    expect(normalizeMemoryEmbedding({ provider: 'local', modelDir: '/m', precision: 7 })).toEqual({ provider: 'local', modelDir: '/m' })
  })

  it('unknown provider is rejected (safely falls back to lexical)', () => {
    expect(normalizeMemoryEmbedding({ provider: 'ollama', modelDir: 'x' })).toBeUndefined()
    expect(normalizeMemoryEmbedding({ provider: 42 })).toBeUndefined()
  })

  it('endpoint fields are ignored on the local form and vice versa', () => {
    const local = normalizeMemoryEmbedding({ provider: 'local', modelDir: '/m', baseURL: 'http://ignored/v1', model: 'ignored' })
    expect(local).toEqual({ provider: 'local', modelDir: '/m' })
    // endpoint 形态下混入 modelDir 不影响其自身合法性
    const endpoint = normalizeMemoryEmbedding({ baseURL: 'http://x/v1', apiKeyEnv: '', model: 'm', modelDir: '/m' })
    expect(endpoint?.model).toBe('m')
  })
})

describe('IM peer binding migration to native sessions', () => {
  it('keeps sessionId and drops the old character/chatId fields', () => {
    const migrated = normalizeImPeers({
      'qq:acct:private:p1': {
        sessionId: 'session-a',
        character: 'Example',
        chatId: 'chat.jsonl',
        scope: 'private',
        boundBy: 'manual',
        createdAt: '2026-10-31T00:00:00.000Z',
      },
      // 缺 sessionId 的坏记录直接丢弃，不污染路由。
      broken: { character: 'Example', chatId: 'chat.jsonl', scope: 'private' },
    })
    expect(migrated).toEqual({
      'qq:acct:private:p1': {
        sessionId: 'session-a',
        scope: 'private',
        boundBy: 'manual',
        createdAt: '2026-10-31T00:00:00.000Z',
      },
    })
  })
})

describe('cross-bundle revision conflict detection', () => {
  it('recognizes the conflict by code, not by class identity', () => {
    // Every esbuild product inlines its own copy of tavern-store, so an error
    // thrown by a shared store instance does not satisfy this module's
    // `instanceof`; the code field is the stable signal across bundles.
    expect(isChatRevisionConflict(new ChatRevisionConflictError('rev-a', 'rev-b'))).toBe(true)
    expect(isChatRevisionConflict({ code: 'CHAT_REVISION_CONFLICT' })).toBe(true)
    expect(isChatRevisionConflict({ code: 'MEMORY_REVISION_CONFLICT' })).toBe(false)
    expect(isChatRevisionConflict(new Error('plain'))).toBe(false)
    expect(isChatRevisionConflict(null)).toBe(false)
    expect(isChatRevisionConflict(undefined)).toBe(false)
  })
})
