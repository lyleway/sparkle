// [INPUT] 调用方注入的单节点存活探测（异步，自己吞掉探测错误并给出布尔结论）
// [OUTPUT] findFirstAlive · LivenessWalk
// [POS] 「按给定顺序找第一个活着的节点」的纯编排（无 I/O）。顺序就是优先级，所以结果必须是顺序上的第一个存活节点，
// 而不是最先返回的那个；又不能让一串死节点把等待拖成「死节点数 × 超时」，因此分批并发测活：
// 批内并发、批间串行，某批出现存活节点就停（同批里排在它之后的节点也测了，死的同样记入 dead）。

export interface LivenessWalk {
  /** 顺序上第一个存活的节点；候选测完都没有存活的为 undefined。 */
  alive: string | undefined
  /** 实际测过且判死的节点，按候选顺序。 */
  dead: string[]
  /** 实际发起探测的节点数：找到存活节点后，后面的批次不再测。 */
  tested: number
}

export async function findFirstAlive(
  candidates: readonly string[],
  isAlive: (name: string) => Promise<boolean>,
  concurrency: number
): Promise<LivenessWalk> {
  const batchSize = Math.max(1, Math.floor(concurrency))
  const dead: string[] = []
  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize)
    const verdicts = await Promise.all(batch.map(isAlive))
    dead.push(...batch.filter((_, index) => !verdicts[index]))
    const firstAlive = verdicts.indexOf(true)
    if (firstAlive >= 0) {
      return { alive: batch[firstAlive], dead, tested: start + batch.length }
    }
  }
  return { alive: undefined, dead, tested: candidates.length }
}
