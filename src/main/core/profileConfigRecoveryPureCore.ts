// [INPUT] 无本地依赖
// [OUTPUT] isBlankProfileConfigRaw · isEmptyPersistableProfileConfig · profileIdFromSubscriptionFile · mergeProfileConfigItems · buildRecoveredProfileItemFromDisk
// [POS] 订阅配置恢复的纯决策层：判定 `profile.yaml` 是否空 / 损坏、从磁盘订阅文件名反推订阅 id、合并条目与构造恢复条目。不含 IO。

/** 只看有没有订阅条目（`- id:` 行）：空文件、`items: []`、`items:` 都没有条目。 */
export function isBlankProfileConfigRaw(raw: string): boolean {
  return !/^\s*-\s+id:/m.test(raw)
}

export function isEmptyPersistableProfileConfig(config: ProfileConfig): boolean {
  return !Array.isArray(config.items) || config.items.length === 0
}

const AUX_PROFILE_SUFFIXES = ['-proxies.yaml', '-raw-download.yaml'] as const

export function profileIdFromSubscriptionFile(fileName: string): string | null {
  if (!fileName.endsWith('.yaml')) {
    return null
  }
  if (fileName === 'default.yaml') {
    return null
  }
  if (AUX_PROFILE_SUFFIXES.some((suffix) => fileName.endsWith(suffix))) {
    return null
  }
  return fileName.slice(0, -'.yaml'.length)
}

export function mergeProfileConfigItems(
  primary: ProfileItem[],
  secondary: ProfileItem[]
): ProfileItem[] {
  const merged = [...primary]
  const seen = new Set(primary.map((item) => item.id))
  for (const item of secondary) {
    if (seen.has(item.id)) {
      continue
    }
    merged.push(item)
    seen.add(item.id)
  }
  return merged
}

export function buildRecoveredProfileItemFromDisk(id: string, updatedMs: number): ProfileItem {
  return {
    id,
    name: id.endsWith('sub001') ? (id.startsWith('77caf1') ? '移动订阅' : '主订阅') : id,
    type: 'remote',
    autoUpdate: true,
    disableRemoteInterval: true,
    substore: false,
    interval: 240,
    updateTime: '07:00',
    override: [],
    useProxy: false,
    updated: updatedMs,
    locked: false
  }
}
