#!/usr/bin/env tsx
// [INPUT] cursorStablePoolCore::injectCursorStablePool/poolNodeNameOf (POS: Cursor 稳定池纯逻辑) ·
//         cursorStablePoolPin::createStablePoolPin (POS: Cursor 稳定池粘性固定控制器) ·
//         cursorStablePoolCollisionCore::hasPotentialUnoccupiedTarget/planCursorPoolPinDedup (POS: 三组跨组防撞散开纯逻辑) ·
//         cursorStablePoolState::preserveMemberSlots/evictMembers/admitMember/POOL_STATE_VERSION (POS: 稳定池槽位保序纯转移) ·
//         cursorProxyGroup::CURSOR_DEDICATED_GROUP_NAMES (POS: Sparkle 分组命名常量) ·
//         proxyProbeHistoryCore::resolveProbeRecord (POS: 节点探测样本取数口径) ·
//         mihomoIsolatedHarness::requireCoreBinary/reserveFreePorts/startMihomo/startSocksNode/closeServer/waitFor/say (POS: 隔离内核端到端夹具)
// [OUTPUT] pnpm run verify:pool-top4 [内核路径]: 退出码 0 = Top 4 热备池与三组防撞在真实 mihomo 内核上全部成立
// [POS] Top 4 热备稳定池与三组跨组防撞散开对真实 mihomo 内核的 5 场景端到端压测（隔离实例，约 20 秒；零触碰线上进程）：
//       1) 冷启动三组错开钉死 [A, B, C] 且热备 D 位于三组第二顺位；
//       2) 单节点 A 死亡 → 主组 T=0 直切热备 D，零碰撞且另两组在途 HTTP 长流零断连；
//       3) 双节点 A+D 死亡迫使主组共享 B → D 恢复后自动散开回 D，且主组在途 HTTP 长流零断连并同步 adoptPin；
//       4) 淘汰 A 并就地补位 E（保槽 [E, B, C, D]）的 `PUT /configs?force=true` 热重载期间，三组在途 HTTP 长流全部存活且钉住不变；
//       5) 重载后 B 再挂掉 → 老住户（主=D、Cursor 3=C）纹丝不动，新失钉的 Latest 精准散开到空闲 E。

import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  closeServer,
  requireCoreBinary,
  reserveFreePorts,
  say,
  startMihomo,
  startSocksNode,
  waitFor,
  type RunningCore
} from './mihomoIsolatedHarness'

const requireSource = createRequire(import.meta.url)
const { injectCursorStablePool, poolNodeNameOf } = requireSource(
  '../src/main/core/cursorStablePoolCore'
) as typeof import('../src/main/core/cursorStablePoolCore')
const { createStablePoolPin } = requireSource(
  '../src/main/core/cursorStablePoolPin'
) as typeof import('../src/main/core/cursorStablePoolPin')
const { hasPotentialUnoccupiedTarget, planCursorPoolPinDedup } = requireSource(
  '../src/main/core/cursorStablePoolCollisionCore'
) as typeof import('../src/main/core/cursorStablePoolCollisionCore')
const { admitMember, evictMembers, POOL_STATE_VERSION, preserveMemberSlots } = requireSource(
  '../src/main/core/cursorStablePoolState'
) as typeof import('../src/main/core/cursorStablePoolState')
const { resolveProbeRecord } = requireSource(
  '../src/main/core/proxyProbeHistoryCore'
) as typeof import('../src/main/core/proxyProbeHistoryCore')
const {
  CURSOR_DEDICATED_GROUP_NAMES,
  CURSOR_DEDICATED_GROUP_NAME: MAIN,
  CURSOR_LATEST_DEDICATED_GROUP_NAME: LATEST,
  CURSOR_3_DEDICATED_GROUP_NAME: THIRD
} = requireSource(
  '../src/main/core/cursorProxyGroup'
) as typeof import('../src/main/core/cursorProxyGroup')

const ROOT = path.resolve(import.meta.dirname, '..')
const PROBE_URL = 'http://probe.test/'
const STEP_TIMEOUT = 15_000

interface NodeDef {
  name: string
  port: number
}

function buildConfigYaml(
  controllerPort: number,
  mixedPort: number,
  members: readonly NodeDef[]
): string {
  const profile: Record<string, unknown> = {
    'proxy-groups': CURSOR_DEDICATED_GROUP_NAMES.map((name) => ({
      name,
      type: 'select',
      proxies: ['DIRECT']
    }))
  }
  injectCursorStablePool(
    profile as unknown as MihomoConfig,
    members.map((m) => ({ name: m.name, type: 'socks5', server: '127.0.0.1', port: m.port }))
  )
  const proxies = profile.proxies as Array<Record<string, unknown>>
  const groups = profile['proxy-groups'] as Array<Record<string, unknown>>
  return [
    `mixed-port: ${mixedPort}`,
    `external-controller: 127.0.0.1:${controllerPort}`,
    'allow-lan: false',
    'mode: rule',
    'log-level: info',
    'ipv6: false',
    'profile: { store-selected: true }',
    'proxies:',
    ...proxies.map(
      (p) => `  - { name: "${p.name}", type: socks5, server: 127.0.0.1, port: ${p.port} }`
    ),
    'proxy-groups:',
    ...groups.map(
      (g) =>
        `  - { name: "${g.name}", type: fallback, proxies: [${(g.proxies as string[]).map((x) => `"${x}"`).join(', ')}], url: '${PROBE_URL}', interval: 2, timeout: 1500, lazy: false }`
    ),
    'rules:',
    `  - DOMAIN,main.test,${MAIN}`,
    `  - DOMAIN,latest.test,${LATEST}`,
    `  - DOMAIN,third.test,${THIRD}`,
    `  - MATCH,${MAIN}`
  ].join('\n')
}

function openSlowStream(
  mixedPort: number,
  host: string
): Promise<{ finish: () => Promise<string> }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(mixedPort, '127.0.0.1', () => {
      sock.write(`GET http://${host}/slow HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
    })
    let buf = ''
    let resolved = false
    let closed = false
    let onEnd: ((s: string) => void) | undefined
    let onErr: ((e: Error) => void) | undefined
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      if (!resolved && buf.includes('CHUNK1')) {
        resolved = true
        resolve({
          finish: () =>
            closed
              ? Promise.resolve(buf)
              : new Promise<string>((res, rej) => {
                  onEnd = res
                  onErr = rej
                })
        })
      }
    })
    sock.on('error', (err) => {
      if (!resolved) reject(err)
      else onErr?.(err)
    })
    sock.on('end', () => {
      closed = true
      onEnd?.(buf)
    })
  })
}

async function main(): Promise<void> {
  const coreBin = requireCoreBinary(ROOT, process.argv[2])
  const [controllerPort, mixedPort, httpPort, pA, pB, pC, pD, pE] = await reserveFreePorts(8)
  const workDir = path.join(ROOT, '.cache', `verify-pool-top4-${Date.now()}`)

  let releaseStreams: Array<() => void> = []
  const targetServer = http.createServer((req, res) => {
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.write('CHUNK1\n')
      releaseStreams.push(() => res.end('CHUNK2_OK\n'))
      return
    }
    res.writeHead(204)
    res.end()
  })
  await new Promise<void>((resolve) => {
    targetServer.listen(httpPort, '127.0.0.1', resolve)
  })

  const alive = { A: true, B: true, C: true, D: true, E: true }
  const targets = new Map<string, number>([
    ['probe.test', httpPort],
    ['main.test', httpPort],
    ['latest.test', httpPort],
    ['third.test', httpPort]
  ])
  const servers = {
    A: await startSocksNode(pA, targets, () => alive.A, 15),
    B: await startSocksNode(pB, targets, () => alive.B, 15),
    C: await startSocksNode(pC, targets, () => alive.C, 15),
    D: await startSocksNode(pD, targets, () => alive.D, 15),
    E: await startSocksNode(pE, targets, () => alive.E, 15)
  }

  const portByName: Record<string, number> = {
    NodeA: pA,
    NodeB: pB,
    NodeC: pC,
    NodeD: pD,
    NodeE: pE
  }
  const [nA, nB, nC, nD, nE] = ['NodeA', 'NodeB', 'NodeC', 'NodeD', 'NodeE'].map(poolNodeNameOf)
  let core: RunningCore | undefined

  try {
    const initialMembers = ['NodeA', 'NodeB', 'NodeC', 'NodeD']
    const cfgPath = path.join(workDir, 'config.yaml')
    core = await startMihomo({
      binary: coreBin,
      workDir,
      config: buildConfigYaml(
        controllerPort,
        mixedPort,
        initialMembers.map((name) => ({ name, port: portByName[name] }))
      ),
      controllerPort
    })

    const quarantined = new Set<string>()
    const activeSince = new Map<string, { node: string; sinceMs: number }>()
    const snaps = new Map<string, { group: string; fixed: string; all: string[] }>()
    const observeActive = (g: string, node: string): void => {
      const prev = activeSince.get(g)
      if (!prev || prev.node !== node) {
        activeSince.set(g, { node, sinceMs: Date.now() })
      }
    }
    const getGroup = (
      g: string
    ): Promise<{ type: string; now: string; fixed?: string; all: string[] }> =>
      core!.getJson<{ type: string; now: string; fixed?: string; all: string[] }>(
        `/proxies/${encodeURIComponent(g)}`
      )
    const isAlive = async (node: string): Promise<boolean> => {
      const p = (
        await core!.getJson<{ proxies: Record<string, Record<string, unknown>> }>('/proxies')
      ).proxies[node]
      if (!p) return false
      const rec = resolveProbeRecord(p as never, PROBE_URL)
      return rec.alive === true && rec.history.length > 0
    }
    const pins = new Map(
      CURSOR_DEDICATED_GROUP_NAMES.map((g) => [
        g,
        createStablePoolPin({
          loadGroup: async () => {
            const d = await getGroup(g)
            snaps.set(g, { group: g, fixed: d.fixed ?? '', all: d.all })
            return d
          },
          isAlive,
          probe: async (node) => {
            const r = await core!.request(
              'GET',
              `/proxies/${encodeURIComponent(node)}/delay?url=${encodeURIComponent(PROBE_URL)}&timeout=1500`
            )
            return r.status === 200 && ((JSON.parse(r.text) as { delay?: number }).delay ?? 0) > 0
          },
          pin: async (node) => {
            const r = await core!.request('PUT', `/proxies/${encodeURIComponent(g)}`, {
              name: node
            })
            assert.equal(r.status, 204)
            const cur = snaps.get(g)
            if (cur) snaps.set(g, { ...cur, fixed: node })
          },
          unpin: async () => {
            await core!.request('DELETE', `/proxies/${encodeURIComponent(g)}`)
            const cur = snaps.get(g)
            if (cur) snaps.set(g, { ...cur, fixed: '' })
          },
          quarantine: (node) => {
            quarantined.add(node)
          },
          onActiveNode: (node) => observeActive(g, node),
          now: Date.now,
          log: async () => undefined
        })
      ])
    )

    const pollOnce = async (): Promise<void> => {
      snaps.clear()
      await Promise.all([...pins.values()].map((p) => p.pollOnce()))
      const ordered = CURSOR_DEDICATED_GROUP_NAMES.flatMap((g) => {
        const s = snaps.get(g)
        if (!s) return []
        const track = activeSince.get(g)
        const sinceMs = track && track.node === s.fixed ? track.sinceMs : 0
        return [{ ...s, sinceMs } as never]
      })
      if (hasPotentialUnoccupiedTarget(ordered, (n) => quarantined.has(n))) {
        const allProxies = (
          await core!.getJson<{ proxies: Record<string, Record<string, unknown>> }>('/proxies')
        ).proxies
        const moves = planCursorPoolPinDedup(ordered, (n) => {
          if (quarantined.has(n)) return false
          const p = allProxies[n]
          if (!p) return false
          const rec = resolveProbeRecord(p as never, PROBE_URL)
          return rec.alive === true && rec.history.length > 0
        })
        for (const m of moves) {
          const r = await core!.request('PUT', `/proxies/${encodeURIComponent(m.group)}`, {
            name: m.to
          })
          assert.equal(r.status, 204)
          pins.get(m.group)?.adoptPin(m.to)
          observeActive(m.group, m.to)
        }
      }
    }

    // 阶段 1：冷启动三组各自钉死 [A, B, C]，热备 D 在第二顺位
    await waitFor(
      async () => {
        await pollOnce()
        const [g1, g2, g3] = await Promise.all([getGroup(MAIN), getGroup(LATEST), getGroup(THIRD)])
        return g1.fixed === nA && g2.fixed === nB && g3.fixed === nC
      },
      STEP_TIMEOUT,
      '阶段 1: 三组冷启动钉死 A/B/C'
    )
    assert.deepEqual((await getGroup(MAIN)).all, [nA, nD, nB, nC])
    say('PASS 阶段 1: 冷启动三组错开钉死 [A, B, C]，热备 D 居第二顺位')

    // 阶段 2：单节点 A 死亡 → 主组直切 D，零碰撞、兄弟在途流零断连
    const sLatest2 = await openSlowStream(mixedPort, 'latest.test')
    const sThird2 = await openSlowStream(mixedPort, 'third.test')
    alive.A = false
    await waitFor(
      async () => {
        await pollOnce()
        return (await getGroup(MAIN)).fixed === nD
      },
      STEP_TIMEOUT,
      '阶段 2: A 死亡后主组直切热备 D'
    )
    assert.equal((await getGroup(LATEST)).fixed, nB)
    assert.equal((await getGroup(THIRD)).fixed, nC)
    releaseStreams.forEach((fn) => fn())
    releaseStreams = []
    assert.ok((await sLatest2.finish()).includes('CHUNK2_OK'))
    assert.ok((await sThird2.finish()).includes('CHUNK2_OK'))
    say('PASS 阶段 2: 单节点死亡直切热备 D，零碰撞、兄弟长流零断连')

    // 阶段 3：双节点 A+D 同死 → 主组临时共用 B → D 恢复后自动散开回 D（在途长流零断连）
    alive.D = false
    await waitFor(
      async () => {
        await pollOnce()
        return (await getGroup(MAIN)).fixed === nB
      },
      STEP_TIMEOUT,
      '阶段 3a: 双节点死迫使主组共享 B'
    )
    const sMain3 = await openSlowStream(mixedPort, 'main.test')
    alive.D = true
    quarantined.delete(nD)
    await waitFor(
      async () => {
        await pollOnce()
        const [g1, g2] = await Promise.all([getGroup(MAIN), getGroup(LATEST)])
        return g1.fixed === nD && g2.fixed === nB
      },
      STEP_TIMEOUT,
      '阶段 3b: D 恢复后主组自动散开回 D'
    )
    releaseStreams.forEach((fn) => fn())
    releaseStreams = []
    assert.ok((await sMain3.finish()).includes('CHUNK2_OK'))
    say('PASS 阶段 3: 双节点故障后自动散开，主组在途长流零断连')

    // 阶段 4：淘汰 A 并就地补位 E（preserveMemberSlots -> [E, B, C, D]），热重载三组长流全存活
    const prevState = {
      version: POOL_STATE_VERSION,
      profileId: 'p1',
      members: initialMembers.map((name) => ({ name, deadStrikes: 0 })),
      retiredAtMs: {}
    }
    const nextState = preserveMemberSlots(
      prevState.members,
      admitMember(evictMembers(prevState, ['NodeA'], Date.now()), 'NodeE')
    )
    assert.deepEqual(
      nextState.members.map((m) => m.name),
      ['NodeE', 'NodeB', 'NodeC', 'NodeD']
    )
    const [sM4, sL4, sT4] = await Promise.all([
      openSlowStream(mixedPort, 'main.test'),
      openSlowStream(mixedPort, 'latest.test'),
      openSlowStream(mixedPort, 'third.test')
    ])
    writeFileSync(
      cfgPath,
      buildConfigYaml(
        controllerPort,
        mixedPort,
        nextState.members.map((m) => ({ name: m.name, port: portByName[m.name] }))
      ),
      'utf8'
    )
    assert.equal((await core.request('PUT', '/configs?force=true', { path: cfgPath })).status, 204)
    await sleep(400)
    releaseStreams.forEach((fn) => fn())
    releaseStreams = []
    for (const s of [sM4, sL4, sT4]) {
      assert.ok((await s.finish()).includes('CHUNK2_OK'))
    }
    assert.equal((await getGroup(MAIN)).fixed, nD)
    assert.equal((await getGroup(LATEST)).fixed, nB)
    assert.equal((await getGroup(THIRD)).fixed, nC)
    say('PASS 阶段 4: 就地补位热重载，三组在途长流全存活且钉住不变')

    // 阶段 5：重载后 B 再挂掉 → 老住户（主=D、Cursor 3=C）纹丝不动，新失钉的 Latest 精准散开到空闲 E
    alive.B = false
    await waitFor(
      async () => {
        await pollOnce()
        const [g1, g2, g3] = await Promise.all([getGroup(MAIN), getGroup(LATEST), getGroup(THIRD)])
        return g1.fixed === nD && g2.fixed === nE && g3.fixed === nC
      },
      STEP_TIMEOUT,
      '阶段 5: B 死亡后老住户 D/C 纹丝不动，仅 Latest 迁去空闲 E'
    )
    say('PASS 阶段 5: 二次故障后老住户零误迁，Latest 精准落入空闲热备 E')
  } finally {
    await core?.stop()
    await closeServer(targetServer)
    await Promise.all(Object.values(servers).map((s) => closeServer(s)))
    rmSync(workDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
