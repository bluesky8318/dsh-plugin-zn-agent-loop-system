/**
 * 客户端半边的文案字典。只管注册到宿主上的几个入口（面板标题、菜单项、侧栏按钮）；
 * 大盘页面里的文字本来就是中文教学口径，不翻译。
 * @module dsh-plugin-zn-agent-loop-system/client/locales
 */

export const zh = {
  title: 'Loop 工作台',
  menuOpen: '打开 Loop 工作台（交付流水线）',
  sidebar: 'Loop 工作台',
} as const

export type LocaleKey = keyof typeof zh

export const en: Record<LocaleKey, string> = {
  title: 'Loop Workbench',
  menuOpen: 'Open Loop Workbench (delivery line)',
  sidebar: 'Loop Workbench',
}
