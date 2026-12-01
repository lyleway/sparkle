// [INPUT] 无
// [OUTPUT] AGY_PROBE_EFFORT · AGY_PROBE_ARGS · AGY_PROBE_METHOD
// [POS] 探测手段的唯一定义（纯常量）：探测时官方 agy CLI 带哪些命令行参数。
// 只指定推理强度、不指定模型：模型目录由服务端更替，写死的模型名一旦下线，CLI 会在请求发出之前就以
// `invalid model selection` 拒掉每一次探测；默认模型始终有效，`--effort low` 让它用最低推理强度，请求仍然很小。
// `AGY_PROBE_METHOD` 由参数派生，是巡检状态的「手段标识」：手段一变，旧手段得出的退避与超时累计随之作废（见 sparkleAgyState）。

export const AGY_PROBE_EFFORT = 'low'

export const AGY_PROBE_ARGS = ['--effort', AGY_PROBE_EFFORT] as const

export const AGY_PROBE_METHOD: string = AGY_PROBE_ARGS.join(' ')
