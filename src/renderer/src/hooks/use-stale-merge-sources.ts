import { useProfileConfig } from '@renderer/hooks/use-profile-config'
import { staleMergeSources, type StaleSubscription } from '@sparkle-core/subscriptionStalenessCore'

/**
 * 合并订阅里已经停更的来源，非合并订阅恒为空。
 * 判定随时间推移而变，不缓存：缓存会让提示滞后到下一次订阅列表变动。
 */
export function useStaleMergeSources(item: ProfileItem): StaleSubscription[] {
  const { profileConfig } = useProfileConfig()
  return staleMergeSources(item, profileConfig?.items ?? [], Date.now())
}
