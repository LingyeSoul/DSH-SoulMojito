/**
 * Detached host Session factory for tests against the real DSH runtime.
 *
 * DSH 0.3.0 split `Session`/`SessionStore` out of `@deepseek-ai/dsh-session`
 * into `@deepseek-ai/dsh-session-store` and moved Session construction to
 * `Session.fromData(data, { mode, projections })` over `SessionData`. This
 * helper rebuilds the old detached-session ergonomics synchronously with real
 * host validation (`checkSessionLog`), real array data, and the real
 * `SessionDataService` implementation.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export interface HostCordisModule {
  readonly Context: new () => unknown
}

export interface HostSessionModule {
  readonly checkSessionLog: (
    id: string,
    header: unknown,
    seed: readonly unknown[],
    inheritedEventCount: number,
    eventState: 'snapshot',
  ) => unknown
  readonly KNOWN_SESSION_EVENT_TYPES: ReadonlySet<string>
  readonly appendPluginRecord?: unknown
  readonly pluginRecordOf?: unknown
}

interface HostSessionDataModule {
  readonly ArraySessionData: new (log: unknown, service: unknown) => unknown
}

interface HostPersistedDataModule {
  readonly PersistedSessionDataService: new (ctx: unknown) => unknown
}

export interface HostSessionStoreModule {
  readonly Session: {
    fromData(data: unknown, options: { readonly mode: 'create'; readonly projections: readonly unknown[] }): unknown
  }
  readonly appendPluginRecord?: unknown
  readonly pluginRecordOf?: unknown
}

export interface CreateDetachedSessionArgs {
  readonly id: string
  readonly seed: readonly unknown[]
  readonly header: unknown
  readonly inheritedEventCount: number
  readonly projections: readonly unknown[]
}

export interface DetachedHostFixture {
  readonly session: HostSessionModule
  readonly sessionStore: HostSessionStoreModule
  readonly createSession: (args: CreateDetachedSessionArgs) => unknown
}

/**
 * Load the 0.3.0 session packages from one `@deepseek-ai` directory and return
 * a synchronous detached-session factory.
 */
export async function loadDetachedHostFixture(scopeDir: string): Promise<DetachedHostFixture> {
  const load = <T>(relative: string): Promise<T> => import(pathToFileURL(join(scopeDir, relative)).href) as Promise<T>
  const [cordis, session, sessionData, persisted, sessionStore] = await Promise.all([
    load<HostCordisModule>('cordis/lib/index.js'),
    load<HostSessionModule>('dsh-session/lib/index.js'),
    load<HostSessionDataModule>('dsh-session-data/lib/index.js'),
    load<HostPersistedDataModule>('dsh-session-data-persisted/lib/index.js'),
    load<HostSessionStoreModule>('dsh-session-store/lib/index.js'),
  ])
  const ctx = new cordis.Context()
  const service = new persisted.PersistedSessionDataService(ctx)
  return {
    session,
    sessionStore,
    createSession: (args: CreateDetachedSessionArgs): unknown => {
      const log = session.checkSessionLog(args.id, args.header, args.seed, args.inheritedEventCount, 'snapshot')
      const data = new sessionData.ArraySessionData(log, service)
      return sessionStore.Session.fromData(data, { mode: 'create', projections: args.projections })
    },
  }
}
