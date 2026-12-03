// [INPUT] 调用方给的候选账号与当前时间（不读时钟）
// [OUTPUT] PROBE_ACCOUNT_COOLDOWN_MS · AccountCooldown · createAccountCooldown
// [POS] 探测账号的冷却（纯逻辑，状态只在返回的对象里）：在 CLI 上跑过才发现不可用的账号冷却一段时间，
// 期间别的账号能用就先不试它，否则每个节点都要先在它身上白跑一次；
// 全都在冷却时不看冷却、仍按文件顺序全部试一遍，这样用户处理完账号后下一次探测就能恢复，不会被冷却锁住。

/** 被判不可用的探测账号冷却多久：与 pin 复测周期同量级，复测时才再给它一次机会。 */
export const PROBE_ACCOUNT_COOLDOWN_MS = 30 * 60 * 1000

export interface AccountCooldown {
  /** 这次该试哪些账号、按什么顺序：保持文件顺序、去掉冷却中的；全在冷却时不看冷却，免得把探测锁死。 */
  order: (accounts: readonly string[], now: number) => string[]
  /** 从 `now` 起冷却；已经在冷却的重新计时。 */
  cool: (account: string, now: number) => void
  /** 立即解除冷却（账号又能用了）。 */
  clear: (account: string) => void
}

export function createAccountCooldown(
  durationMs: number = PROBE_ACCOUNT_COOLDOWN_MS
): AccountCooldown {
  const coolUntil = new Map<string, number>()
  return {
    order: (accounts, now) => {
      const ready = accounts.filter((account) => (coolUntil.get(account) ?? 0) <= now)
      return ready.length > 0 ? ready : [...accounts]
    },
    cool: (account, now) => {
      coolUntil.set(account, now + durationMs)
    },
    clear: (account) => {
      coolUntil.delete(account)
    }
  }
}
