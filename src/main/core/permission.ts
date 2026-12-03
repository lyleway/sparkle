import { execFile } from 'child_process'
import { promisify } from 'util'
import { mihomoCorePath } from '../utils/dirs'
import { execWithElevation, type ElevationOptions } from '../utils/elevation'
import { UserCancelledError, isUserCancelledError } from '../utils/userCancelledError'
import { checkCorePermissionPathSync, hasSetuidPermission } from './permission-check'
import { buildCorePermissionScript, type CorePermissionAction } from './permissionScriptCore'
import { createElevateTask } from '../sys/misc'

type CoreName = 'mihomo' | 'mihomo-alpha'

const allCores: CoreName[] = ['mihomo', 'mihomo-alpha']

/** macOS / Linux：一次授权框处理全部目标内核（不会为每个内核各弹一个）。 */
async function applyCorePermission(
  action: CorePermissionAction,
  cores: CoreName[],
  options: ElevationOptions
): Promise<void> {
  const { platform } = process
  if (platform !== 'darwin' && platform !== 'linux') {
    return
  }
  const script = buildCorePermissionScript(action, platform)
  try {
    await execWithElevation('sh', ['-c', script, 'sh', ...cores.map(mihomoCorePath)], options)
  } catch (error) {
    if (isUserCancelledError(error)) {
      throw new UserCancelledError()
    }
    throw error
  }
}

export async function manualGrantCorePermition(
  cores: CoreName[] = allCores,
  options: ElevationOptions = {}
): Promise<void> {
  if (process.platform === 'win32') {
    try {
      await createElevateTask()
    } catch (error) {
      if (isUserCancelledError(error)) {
        throw new UserCancelledError()
      }
      throw error
    }
    return
  }

  await applyCorePermission('grant', cores, options)
}

export function checkCorePermissionSync(coreName: CoreName): boolean {
  return checkCorePermissionPathSync(mihomoCorePath(coreName))
}

export async function checkCorePermission(): Promise<{ mihomo: boolean; 'mihomo-alpha': boolean }> {
  const execFilePromise = promisify(execFile)

  const checkPermission = async (coreName: CoreName): Promise<boolean> => {
    try {
      const corePath = mihomoCorePath(coreName)
      const { stdout } = await execFilePromise('ls', ['-l', corePath])
      const permissions = stdout.trim().split(/\s+/)[0]
      return hasSetuidPermission(permissions)
    } catch (error) {
      return false
    }
  }

  const [mihomoPermission, mihomoAlphaPermission] = await Promise.all([
    checkPermission('mihomo'),
    checkPermission('mihomo-alpha')
  ])

  return {
    mihomo: mihomoPermission,
    'mihomo-alpha': mihomoAlphaPermission
  }
}

export async function revokeCorePermission(
  cores: CoreName[] = allCores,
  options: ElevationOptions = {}
): Promise<void> {
  await applyCorePermission('revoke', cores, options)
}
