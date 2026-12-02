// [INPUT] node:test 钩子 · utils/dirs::dataDir (POS: 应用目录与路径常量，被模块替身接管) · utils/log::appendAppLog (POS: 应用日志，被模块替身接管) · sparkleAgyState (POS: agy 巡检状态持久化，被测，替身就位后才加载)
// [OUTPUT] useAgyStateRig · AgyStateRig
// [POS] sparkleAgyState 测试夹具：每个用例一个空的临时数据目录，被测模块在 `dataDir` 与应用日志的替身就位后才加载；提供状态文件路径与被测模块写出的日志。仅供测试使用。

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, mock } from 'node:test'
import type * as AgyState from './sparkleAgyState'

export interface AgyStateRig {
  /** 被测模块：在 `before` 里加载，只能在用例里读取。 */
  readonly store: typeof AgyState
  /** 本用例的数据目录（每个用例开始时是空的）。 */
  readonly dataDir: string
  /** 本用例里状态文件的路径。 */
  stateFile: () => string
  /** 本用例里被测模块写出的应用日志（每个用例开始时是空的）。 */
  readonly logs: readonly string[]
}

export function useAgyStateRig(): AgyStateRig {
  let root = ''
  let dataDir = ''
  let store: typeof AgyState | undefined
  const logs: string[] = []

  before(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sparkle-agy-state-'))
    mock.module('../utils/dirs', { exports: { dataDir: () => dataDir } })
    mock.module('../utils/log', {
      exports: {
        appendAppLog: async (line: string): Promise<void> => {
          logs.push(line)
        }
      }
    })
    store = require('./sparkleAgyState') as typeof AgyState
  })

  after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    dataDir = path.join(root, 'data')
    rmSync(dataDir, { recursive: true, force: true })
    mkdirSync(dataDir, { recursive: true })
    logs.length = 0
  })

  return {
    get store(): typeof AgyState {
      if (!store) {
        throw new Error('被测模块在 before 钩子里才加载，只能在用例里使用')
      }
      return store
    },
    get dataDir(): string {
      return dataDir
    },
    stateFile: () => path.join(dataDir, 'sparkle-agy-state.json'),
    logs
  }
}
