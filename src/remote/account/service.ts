import {
  accountUsageProvider,
  type AcpAccountProvider,
  type AcpAccountUsageView,
} from '../../contract/account-usage.ts'
import { acpProbeConfigKey, acpRouteId, type AcpAgentConfig } from '../../contract/agent-config.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import { readAccountCli } from './cli.ts'
import { readAntigravityAccount } from './antigravity.ts'
import { hasAccountFields } from './fields.ts'

import { quotaCache } from './cache.ts'

const REFRESH_INTERVAL_MS = 60_000
const EMPTY = { checkedAt: null, plan: null, credits: null, windows: [] } as const
const UNSUPPORTED: AcpAccountUsageView = { ...EMPTY, provider: null, status: 'unsupported' }

interface AccountEntry {
  key: string
  value?: AcpAccountUsageView | undefined
  attemptedAt?: number
  cache: ReturnType<typeof quotaCache>
  pending?: Promise<AcpAccountUsageView>
  stop: AbortController
}

/** One Host owner for profile-scoped account snapshots and refreshes. */
export class AccountUsageService {
  private readonly entries = new Map<string, AccountEntry>()
  private closed = false
  private readonly inFlight = new Set<Promise<AcpAccountUsageView>>()
  constructor(
    private readonly subprocess: SubprocessSeamResolution,
    private readonly profiles: () => ReadonlyMap<string, AcpAgentConfig>,
    private readonly platform: string = process.platform,
    private readonly generations?: () => Readonly<Record<string, string>>,
  ) {}

  async read(id: string, refresh?: boolean): Promise<AcpAccountUsageView> {
    const profiles = this.profiles()
    const generations = this.generations?.()
    const key = (agent: string, profile: AcpAgentConfig, versions = generations) =>
      versions?.[acpRouteId(agent)] ?? acpProbeConfigKey(profile)
    for (const [other, entry] of this.entries) {
      const config = profiles.get(other)
      if (!config || key(other, config) !== entry.key) {
        entry.stop.abort()
        entry.cache?.clear()
        this.entries.delete(other)
      }
    }
    const profile = profiles.get(id)
    if (!profile || this.closed) return UNSUPPORTED
    const provider = accountUsageProvider(id, profile, this.platform, process.env)
    if (!provider) return UNSUPPORTED
    if (!this.subprocess.ok || this.subprocess.seam.localExecution !== true) return { ...UNSUPPORTED, provider }
    const seam = this.subprocess.seam
    if (provider === 'antigravity' && this.platform !== 'win32' && (this.platform !== 'darwin' || !seam.spawnTerminal))
      return { ...UNSUPPORTED, provider }
    let entry = this.entries.get(id)
    if (!entry) {
      const cache = quotaCache(id, profile, provider)
      entry = { key: key(id, profile), stop: new AbortController(), cache, value: cache?.load() }
      this.entries.set(id, entry)
    }
    const snapshot = entry.value ?? { ...EMPTY, status: 'available' as const, provider }
    const age = Date.now() - (entry.attemptedAt ?? snapshot.checkedAt ?? 0)
    const refreshAfterMs = Math.min(REFRESH_INTERVAL_MS, Math.max(0, REFRESH_INTERVAL_MS - age))
    // false reads the snapshot, omitted queries on expiry, true requests a fresh value.
    if (refresh === false || (refresh === undefined && refreshAfterMs > 0)) return { ...snapshot, refreshAfterMs }
    if (entry.pending) return await entry.pending
    const settled = entry
    const operation = this.query(profile, provider, entry.stop.signal)
      .then((value) => {
        const current = this.profiles().get(id)
        if (settled.stop.signal.aborted || !current || key(id, current, this.generations?.()) !== settled.key)
          return UNSUPPORTED
        settled.attemptedAt = Date.now()
        if (value.status === 'ready') settled.cache?.save(value)
        if (value.status === 'signin-required') settled.cache?.clear()
        if (value.status === 'unavailable' && settled.value && hasAccountFields(settled.value))
          value = { ...settled.value, status: 'unavailable' }
        settled.value = value
        return { ...value, refreshAfterMs: REFRESH_INTERVAL_MS }
      })
      .finally(() => {
        this.inFlight.delete(operation)
        delete settled.pending
      })
    this.inFlight.add(operation)
    entry.pending = operation
    return await operation
  }

  async close(): Promise<void> {
    this.closed = true
    const entries = [...this.entries.values()]
    this.entries.clear()
    for (const entry of entries) entry.stop.abort()
    await Promise.allSettled(this.inFlight)
  }

  private async query(
    profile: AcpAgentConfig,
    provider: AcpAccountProvider,
    lifetime: AbortSignal,
  ): Promise<AcpAccountUsageView> {
    if (!this.subprocess.ok) return UNSUPPORTED
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(provider === 'antigravity' ? 25_000 : 10_000)])
    try {
      const fields =
        provider === 'antigravity' && this.platform === 'darwin'
          ? await readAntigravityAccount(this.subprocess.seam, profile, signal)
          : await readAccountCli(this.subprocess.seam, profile, provider, signal)
      lifetime.throwIfAborted()
      if (fields.signInRequired) return { ...EMPTY, provider, status: 'signin-required', checkedAt: Date.now() }
      if (hasAccountFields(fields)) return { ...fields, provider, status: 'ready', checkedAt: Date.now() }
    } catch {
      // CLI diagnostics may include account identities or credentials. Return only the stable state.
    }
    return { ...EMPTY, provider, status: 'unavailable', checkedAt: Date.now() }
  }
}
