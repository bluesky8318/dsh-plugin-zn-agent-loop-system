/**
 * 客户端半边共用的标识常量。
 * 改名时保持 package.json 的 `name`、src/index.ts 的 `name`、cordis.patch.yml 的
 * `id`/`name` 与此处一致。
 * @module dsh-plugin-zn-agent-loop-system/client/constants
 */

/** 插件名：cordis.patch.yml 的行 id、插槽注册的 id、模块加载器登记的 id，三处必须一致。 */
export const NAMESPACE = 'dsh-plugin-zn-agent-loop-system'

/** 客户端半边自己的 locale 字典命名空间。 */
export const LOCALE_NAMESPACE = 'znLoop'

/** 主区面板 id（侧栏图标与面板的匹配键）。 */
export const PANEL_ID = 'zn-loop-workbench'

/** 插件自有路由的守卫头。 */
export const GUARD_HEADER = 'x-zn-loop'
