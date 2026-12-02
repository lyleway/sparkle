import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { AGY_PROBE_METHOD } from './sparkleAgyProbeMethod'
import { useAgyStateRig } from './sparkleAgyStateRig'

const NOW = 1_700_000_000_000

describe('sparkleAgyState durability', () => {
  const rig = useAgyStateRig()
  const { stateFile } = rig
  const tempFile = (): string => `${stateFile()}.tmp`

  describe('reading', () => {
    it('starts from the defaults without a word when there is no file yet', async () => {
      const { state } = await rig.store.openAgyState(NOW)

      assert.equal(state.phase, 'healthy')
      assert.deepEqual(rig.logs, [])
    })

    it('stays quiet about a file it could read', async () => {
      writeFileSync(stateFile(), JSON.stringify({ probeMethod: AGY_PROBE_METHOD }), 'utf8')

      await rig.store.openAgyState(NOW)

      assert.deepEqual(rig.logs, [])
    })

    it('says so once when the file is corrupt, and still starts from the defaults', async () => {
      writeFileSync(stateFile(), '{"phase":', 'utf8')

      const { state } = await rig.store.openAgyState(NOW)

      assert.equal(state.phase, 'healthy')
      assert.equal(rig.logs.length, 1)
      assert.match(
        rig.logs[0],
        /^\[SparkleAgyProbe\]: state file unreadable, starting from defaults: .+\n$/
      )
    })

    it('says so when the file cannot be read at all', async () => {
      mkdirSync(stateFile())

      const { state } = await rig.store.openAgyState(NOW)

      assert.equal(state.phase, 'healthy')
      assert.equal(rig.logs.length, 1)
      assert.match(rig.logs[0], /state file unreadable.*EISDIR/)
    })
  })

  describe('writing', () => {
    it('replaces the stored file whole or not at all', async () => {
      writeFileSync(
        stateFile(),
        JSON.stringify({ probeMethod: AGY_PROBE_METHOD, emptyRounds: 1 }),
        'utf8'
      )
      const stored = readFileSync(stateFile(), 'utf8')
      // 临时文件建不出来：原子写在这一步就失败，已存的文件原样留着；直接覆写的话这里会成功并改掉它。
      mkdirSync(tempFile())
      const handle = await rig.store.openAgyState(NOW)
      handle.state.emptyRounds = 2

      await assert.rejects(handle.commit())

      assert.equal(readFileSync(stateFile(), 'utf8'), stored)
    })

    it('leaves no temporary file behind after a write', async () => {
      const handle = await rig.store.openAgyState(NOW)
      handle.state.emptyRounds = 2

      await handle.commit()

      assert.equal(JSON.parse(readFileSync(stateFile(), 'utf8')).emptyRounds, 2)
      assert.equal(existsSync(tempFile()), false)
    })
  })
})
