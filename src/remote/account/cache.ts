import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { AcpAccountProvider, AcpAccountUsageView } from '../../contract/account-usage.ts'
import { acpProbeConfigKey, type AcpAgentConfig } from '../../contract/agent-config.ts'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const snapshotSchema = z.object({
  signature: z.string(),
  provider: z.string().default('antigravity'),
  checkedAt: z.number().int().positive(),
  plan: z.string().max(80).nullable().default(null),
  credits: z
    .union([z.string().regex(/^\d{1,20}(?:\.\d{1,12})?$/), z.object({ kind: z.enum(['unlimited', 'available']) })])
    .nullable()
    .default(null),
  windows: z.array(
    z.object({
      key: z.string().max(80),
      bucketName: z.string().max(80).nullable().optional(),
      minutes: z.number().int().positive().nullable(),
      remainingPercent: z.number().min(0).max(100),
      resetsAt: z.number().int().min(-8.64e15).max(8.64e15).nullable(),
    }),
  ),
})

export function quotaCache(id: string, profile: AcpAgentConfig, provider: AcpAccountProvider) {
  const root = process.env.DSH_PROFILE_DIR
  if (!root) return
  const path = join(root, 'cache', 'dsh-acp-adapter', digest(id) + '.json')
  const signature = digest(acpProbeConfigKey(profile))
  const remove = (file: string) => {
    try {
      rmSync(file, { force: true })
    } catch {
      /* Cache writes are best effort. */
    }
  }
  return {
    load(): AcpAccountUsageView | undefined {
      try {
        if (statSync(path).size > 65536) return
        const data = snapshotSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
        if (data.signature !== signature || data.provider !== provider || data.checkedAt > Date.now()) return
        const { plan, credits, checkedAt } = data
        if (plan === null && credits === null && !data.windows.length) return
        const windows = data.windows.map(({ bucketName, ...window }) =>
          bucketName === undefined ? window : { ...window, bucketName },
        )
        return { status: 'ready', provider, checkedAt, plan, credits, windows }
      } catch {
        return
      }
    },
    save({ checkedAt, plan, credits, windows }: AcpAccountUsageView) {
      const temporary = path + '.' + randomUUID()
      try {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(temporary, JSON.stringify({ signature, provider, checkedAt, plan, credits, windows }), {
          mode: 0o600,
        })
        renameSync(temporary, path)
      } catch {
        remove(temporary)
      }
    },
    clear() {
      remove(path)
    },
  }
}
