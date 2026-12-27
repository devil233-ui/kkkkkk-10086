/**
 * B站推送「二次解析」的动态类型过滤判定。
 *
 * 独立成文件是为了让判定脱离云崽运行时单测：这里不导入任何运行时依赖。
 */

/**
 * 推送时的「二次解析」是否覆盖该动态类型。
 *
 * 配置缺省时按「全部允许」处理：`Config` 对 default_config 与用户配置只做浅合并，
 * 用户只要写了 `push:` 这一层就可能读不到 parseDynamicTypes，这时必须保持加这道
 * 开关之前的行为，不能因为读不到配置就把二次解析整个关掉。
 * 显式配成空数组是「一个都不解析」，照配置执行。
 */
export const isParseDynamicTypeAllowed = (
  dynamicType: string,
  configured: unknown
): boolean => {
  if (!Array.isArray(configured)) return true
  return (configured as string[]).includes(dynamicType)
}

/**
 * 推送「二次解析」总判定：总开关 `parsedynamic` 打开，且该动态类型在勾选列表里。
 * 视频/图集/专栏的附加内容（视频文件、图集转发、专栏内容转发）都走这一条。
 */
export const isParseDynamicEnabled = (
  dynamicType: string,
  push: { parsedynamic?: boolean, parseDynamicTypes?: unknown } | null | undefined
): boolean => Boolean(push?.parsedynamic) && isParseDynamicTypeAllowed(dynamicType, push?.parseDynamicTypes)
