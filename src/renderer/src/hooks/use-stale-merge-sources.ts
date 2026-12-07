import { useMemo } from 'react'
import { useProfileConfig } from '@renderer/hooks/use-profile-config'
import { staleMergeSources, type StaleMergeSource } from '@sparkle-core/mergeSourceStalenessCore'

/** 合并订阅里已经停更的来源，非合并订阅恒为空；订阅列表一变就重新判定。 */
export function useStaleMergeSources(item: ProfileItem): StaleMergeSource[] {
  const { profileConfig } = useProfileConfig()
  return useMemo(
    () => staleMergeSources(item, profileConfig?.items ?? [], Date.now()),
    [item, profileConfig]
  )
}
