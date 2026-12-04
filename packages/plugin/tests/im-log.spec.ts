import { describe, expect, it } from 'vitest'
import { createImLog, wrapImLogger } from '../src/im/log.js'

describe('im runtime log', () => {
  it('keeps the newest entries within capacity and keeps seq monotonic', () => {
    let now = 0
    const log = createImLog({ capacity: 3, now: () => (now += 1) })
    for (let index = 0; index < 5; index += 1) log.note('info', `entry ${index}`)
    const snapshot = log.read({ limit: 10 })
    expect(snapshot.entries.map((entry) => entry.text)).toEqual(['entry 2', 'entry 3', 'entry 4'])
    expect(snapshot.entries.map((entry) => entry.seq)).toEqual([3, 4, 5])
    expect(snapshot.nextSeq).toBe(5)
  })

  it('reads incrementally after a seq', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    log.note('info', 'first')
    const mark = log.read({ limit: 10 }).nextSeq
    log.note('info', 'second')
    const page = log.read({ limit: 10, afterSeq: mark })
    expect(page.entries.map((entry) => entry.text)).toEqual(['second'])
    expect(page.nextSeq).toBe(2)
  })

  it('filters by minimum level', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    log.note('debug', 'noise')
    log.note('info', 'ok')
    log.note('warn', 'careful')
    log.note('error', 'boom')
    expect(log.read({ limit: 10, minLevel: 'warn' }).entries.map((entry) => entry.text)).toEqual(['careful', 'boom'])
  })

  it('drops blank entries and truncates very long ones', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    log.note('info', '   ')
    log.note('error', 'x'.repeat(5_000))
    const entries = log.read({ limit: 10 }).entries
    expect(entries).toHaveLength(1)
    expect(entries[0]!.text.length).toBeLessThanOrEqual(2_001)
    expect(entries[0]!.text.endsWith('…')).toBe(true)
  })

  it('mirrors every level into the host logger', () => {
    const seen: Array<{ level: string; message: string; meta: unknown }> = []
    const base = {
      debug: (message: unknown, meta?: unknown) => seen.push({ level: 'debug', message: String(message), meta }),
      info: (message: unknown, meta?: unknown) => seen.push({ level: 'info', message: String(message), meta }),
      warn: (message: unknown, meta?: unknown) => seen.push({ level: 'warn', message: String(message), meta }),
      error: (message: unknown, meta?: unknown) => seen.push({ level: 'error', message: String(message), meta }),
    }
    const log = createImLog({ capacity: 10, now: () => 1 })
    const logger = wrapImLogger(base, log)
    logger.info?.('channel online', { accountId: 'a1' })
    logger.warn?.('send failed')
    expect(seen.map((entry) => entry.level)).toEqual(['info', 'warn'])
    expect(seen[0]?.meta).toEqual({ accountId: 'a1' })
    expect(log.read({ limit: 10 }).entries.map((entry) => entry.text)).toEqual(['channel online', 'send failed'])
  })

  it('redacts absolute paths before they reach the browser', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    log.note('warn', 'could not load C:\\Users\\alice\\.dsh\\soulmojito\\im\\secrets\\weixin-a.json')
    log.note('warn', 'failed to read /home/alice/.dsh/tavern/im/runtime/index.js')
    log.note('info', 'QR ready (https://ilinkai.weixin.qq.com)')
    const texts = log.read({ limit: 10 }).entries.map((entry) => entry.text)
    expect(texts[0]).toBe('could not load <path>')
    expect(texts[1]).toBe('failed to read <path>')
    // URL 不是文件路径：斜杠前是冒号，原样保留。
    expect(texts[2]).toBe('QR ready (https://ilinkai.weixin.qq.com)')
  })

  it('redacts quoted, forward-slash and UNC paths too', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    log.note('warn', "open '/home/user/.dsh/soulmojito/im-media/weixin-a/1.png' failed")
    log.note('warn', 'cannot read C:/Users/user/secret.txt')
    log.note('warn', 'network share //server/share/secret.txt is unavailable')
    log.note('warn', 'the file "C:\\Program Files\\App\\secret.txt" is gone')
    const texts = log.read({ limit: 10 }).entries.map((entry) => entry.text)
    expect(texts[0]).toBe("open '<path>' failed")
    expect(texts[1]).toBe('cannot read <path>')
    expect(texts[2]).toBe('network share <path> is unavailable')
    expect(texts[3]).toBe('the file "<path>" is gone')
  })

  it('masks credential query/JSON values before the browser reads them', () => {
    const log = createImLog({ capacity: 40, now: () => 1 })
    log.note('info', 'GET https://x/y?access_token=abc123')
    log.note('info', '{"token":"abc123","user":"bob"}')
    log.note('info', 'request failed: signature=deadbeef&sign=deadbeef&ticket=t1')
    log.note('info', 'password=hunter2 api_key=k-1 apikey=k-2 key=k-3 secret=s-1')
    log.note('info', 'monkey=1 keychain=2 hockey=3')
    const texts = log.read({ limit: 10 }).entries.map((entry) => entry.text)
    expect(texts[0]).toBe('GET https://x/y?access_token=<redacted>')
    expect(texts[0]).not.toContain('abc123')
    expect(texts[1]).toBe('{"token":"<redacted>","user":"bob"}')
    expect(texts[1]).not.toContain('abc123')
    expect(texts[2]).not.toContain('deadbeef')
    expect(texts[2]).not.toContain('t1')
    expect(texts[3]).toBe('password=<redacted> api_key=<redacted> apikey=<redacted> key=<redacted> secret=<redacted>')
    // 普通单词里的 key 片段不能被误伤。
    expect(texts[4]).toBe('monkey=1 keychain=2 hockey=3')
  })

  it('masks Bearer tokens and sk- vendor keys', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    log.note('warn', 'authorization: Bearer sk-EXAMPLE-NOT-A-KEY')
    log.note('warn', `the provider returned sk-${'A'.repeat(20)} in the body`)
    log.note('warn', 'proxy said Bearer abc.def-123+/=')
    const texts = log.read({ limit: 10 }).entries.map((entry) => entry.text)
    expect(texts[0]).toBe('authorization: Bearer <redacted>')
    expect(texts[1]).toBe('the provider returned sk-<redacted> in the body')
    expect(texts[2]).toBe('proxy said Bearer <redacted>')
    for (const text of texts) {
      expect(text).not.toContain('sk-EXAMPLE-NOT-A-KEY')
      expect(text).not.toContain('QLJRVSCBITNTMTRP7648')
      expect(text).not.toContain('abc.def-123')
    }
  })

  it('keeps paths redacted and leaves plain URLs untouched', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    // Placeholder account name: this fixture must never carry a real user path.
    log.note('warn', 'could not read C:\\Users\\example\\.dsh\\soulmojito\\im\\token.json key=abc')
    log.note('info', 'base https://ilinkai.weixin.qq.com/cgi-bin/x?foo=bar')
    const texts = log.read({ limit: 10 }).entries.map((entry) => entry.text)
    expect(texts[0]).toBe('could not read <path> key=<redacted>')
    expect(texts[1]).toBe('base https://ilinkai.weixin.qq.com/cgi-bin/x?foo=bar')
  })

  it('redacts before truncation so a secret cannot straddle the cut', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    log.note('error', `${'x'.repeat(1_990)} access_token=abc123`)
    const text = log.read({ limit: 10 }).entries[0]!.text
    expect(text).not.toContain('abc123')
  })

  it('works without a host logger', () => {
    const log = createImLog({ capacity: 10, now: () => 1 })
    const logger = wrapImLogger(undefined, log)
    expect(() => logger.error?.('only the panel sees this')).not.toThrow()
    expect(log.read({ limit: 10 }).entries).toHaveLength(1)
  })
})
