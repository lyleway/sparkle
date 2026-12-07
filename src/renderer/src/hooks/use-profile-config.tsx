import React, { createContext, useContext, ReactNode, useEffect } from 'react'
import useSWR from 'swr'
import { profileFailureNotice } from '@sparkle-core/profileSubscriptionDisplayCore'
import { formatUnknownErrorForUi } from '@renderer/utils/format-unknown-error'
import { dismissToastNotification, notify } from '@renderer/utils/notification'
import {
  getProfileConfig,
  setProfileConfig as set,
  addProfileItem as add,
  removeProfileItem as remove,
  updateProfileItem as update,
  changeCurrentProfile as change
} from '@renderer/utils/ipc'

interface ProfileConfigContextType {
  profileConfig: ProfileConfig | undefined
  setProfileConfig: (config: ProfileConfig) => Promise<void>
  mutateProfileConfig: () => void
  addProfileItem: (item: Partial<ProfileItem>) => Promise<void>
  updateProfileItem: (item: ProfileItem) => Promise<void>
  removeProfileItem: (id: string) => Promise<void>
  changeCurrentProfile: (id: string) => Promise<void>
}

const ProfileConfigContext = createContext<ProfileConfigContextType | undefined>(undefined)

/** 失败原因常带状态码与服务端返回的片段，比默认时长多留些时间阅读。 */
const FAILURE_TOAST_MS = 8000

const failureToastId = (profileId: string): string => `profile-failure:${profileId}`

/**
 * 订阅操作失败必须在应用内可见：默认的系统通知会被「勿扰」或系统设置静默，
 * 用户只会看到点了刷新却毫无反应。
 */
function reportFailure(error: unknown, item?: Partial<ProfileItem>): void {
  const { title, body } = profileFailureNotice(formatUnknownErrorForUi(error), item)
  notify(title, {
    body,
    id: item?.id ? failureToastId(item.id) : undefined,
    variant: 'danger',
    forceToast: true,
    timeout: FAILURE_TOAST_MS
  })
}

export const ProfileConfigProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { data: profileConfig, mutate: mutateProfileConfig } = useSWR('getProfileConfig', () =>
    getProfileConfig()
  )

  /**
   * 执行一次订阅配置操作：失败给出应用内提示，无论成败都刷新配置与托盘菜单。
   * `item` 是被操作的订阅：失败提示用它点名，成功时撤掉它此前遗留的失败提示。
   */
  const run = async (action: () => Promise<void>, item?: Partial<ProfileItem>): Promise<void> => {
    try {
      await action()
      if (item?.id) {
        dismissToastNotification(failureToastId(item.id))
      }
    } catch (e) {
      reportFailure(e, item)
    } finally {
      mutateProfileConfig()
      window.electron.ipcRenderer.send('updateTrayMenu')
    }
  }

  const setProfileConfig = (config: ProfileConfig): Promise<void> => run(() => set(config))
  const addProfileItem = (item: Partial<ProfileItem>): Promise<void> => run(() => add(item), item)
  const removeProfileItem = (id: string): Promise<void> => run(() => remove(id))
  const updateProfileItem = (item: ProfileItem): Promise<void> => run(() => update(item))
  const changeCurrentProfile = (id: string): Promise<void> => run(() => change(id))

  useEffect(() => {
    window.electron.ipcRenderer.on('profileConfigUpdated', () => {
      mutateProfileConfig()
    })
    return (): void => {
      window.electron.ipcRenderer.removeAllListeners('profileConfigUpdated')
    }
  }, [])

  return (
    <ProfileConfigContext.Provider
      value={{
        profileConfig,
        setProfileConfig,
        mutateProfileConfig,
        addProfileItem,
        removeProfileItem,
        updateProfileItem,
        changeCurrentProfile
      }}
    >
      {children}
    </ProfileConfigContext.Provider>
  )
}

export const useProfileConfig = (): ProfileConfigContextType => {
  const context = useContext(ProfileConfigContext)
  if (context === undefined) {
    throw new Error('useProfileConfig must be used within a ProfileConfigProvider')
  }
  return context
}
