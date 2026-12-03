// [INPUT] sparkleAgyCliClassify::NativeAgyResponse (POS: agy CLI 运行结果的归类) ·
//         sparkleAgyProbeAccountCooldown::createAccountCooldown (POS: 探测账号的冷却) ·
//         sparkleAgyProbeLogin::resolveProbeAccounts/prepareAccountLogin (POS: 探测登录的准备) ·
//         utils/log::appendAppLog (POS: 应用日志与内核日志)
// [OUTPUT] withProbeAccounts
// [POS] 探测账号的换号：探测账号文件列出的账号按文件顺序试，首选用不了（Google 要求先验证 / 登录被拒 / 取不到登录）就在同一个节点上换下一个，
// 探测结论因此仍然属于这个节点；账号层面的失败不是节点的问题，换号时不对节点下结论。
// 只有在 CLI 上跑过才发现不可用的账号才冷却（只记内存，重启清零，规则见 sparkleAgyProbeAccountCooldown）；
// 取不到登录（备份缺失、钥匙串读不了）一看便知、几乎没有成本，修好后又要立刻用上，不冷却。
// 只试文件里列出的账号：Agy 管家里其它账号（含「只手动使用」的）一概不碰。

import { appendAppLog } from '../utils/log'
import type { NativeAgyResponse } from './sparkleAgyCliClassify'
import { createAccountCooldown } from './sparkleAgyProbeAccountCooldown'
import { prepareAccountLogin, resolveProbeAccounts } from './sparkleAgyProbeLogin'

const cooldown = createAccountCooldown()

/** 账号层面的失败：这次用不了这个账号，与出口、节点都无关。 */
type AccountFailure = Extract<NativeAgyResponse, { kind: 'unauthenticated' | 'account-ineligible' }>

function isAccountFailure(response: NativeAgyResponse): response is AccountFailure {
  return response.kind === 'unauthenticated' || response.kind === 'account-ineligible'
}

/** 候选为空时的兜底：账号文件解析成功就至少有一个账号，实际走不到这里。 */
const NO_ACCOUNT_TRIED: AccountFailure = {
  kind: 'unauthenticated',
  reason: 'no probe account could be tried'
}

/**
 * 按账号文件挑账号跑 `run`（参数是探测账号；没指定探测账号时是 undefined，沿用 CLI 自己的登录，只跑一次）。
 * 账号层面的失败换下一个账号重跑，其余结局（拿到响应 / 超时 / 刷新令牌出错 / CLI 起不来 / 调用被拒）与账号无关，原样返回。
 * 所有账号都不可用时返回其中最值得用户处理的一条：要先验证的比登录失效的优先。
 */
export async function withProbeAccounts(
  cliDir: string,
  run: (account: string | undefined) => Promise<NativeAgyResponse>
): Promise<NativeAgyResponse> {
  const plan = await resolveProbeAccounts(cliDir)
  if (plan.kind === 'unavailable') {
    return { kind: 'unauthenticated', reason: plan.reason }
  }
  if (plan.kind === 'default') {
    return run(undefined)
  }

  const candidates = cooldown.order(plan.accounts, Date.now())
  let unusable: AccountFailure | undefined
  for (const [index, account] of candidates.entries()) {
    const login = await prepareAccountLogin(cliDir, account)
    const response: NativeAgyResponse =
      login.kind === 'ready'
        ? await run(account)
        : { kind: 'unauthenticated', reason: login.reason }
    if (!isAccountFailure(response)) {
      cooldown.clear(account)
      return response
    }
    if (login.kind === 'ready') {
      cooldown.cool(account, Date.now())
    }
    if (unusable?.kind !== 'account-ineligible') {
      unusable = response
    }
    if (index < candidates.length - 1) {
      await appendAppLog(
        `[SparkleAgyProbe]: WARN ${response.reason}; trying the next probe account\n`
      ).catch(() => undefined)
    }
  }
  return unusable ?? NO_ACCOUNT_TRIED
}
