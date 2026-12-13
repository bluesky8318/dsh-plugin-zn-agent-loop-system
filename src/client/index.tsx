/**
 * 客户端半边入口：注册文案字典、注入样式，把工作台挂成主区面板，
 * 并在侧栏底部和工作区菜单里各放一个入口。
 *
 * 依赖纪律：浏览器半边不 import 任何宿主侧包。react 由浏览器模块表提供，
 * 宿主的客户端包只以 `import type` 出现（类型擦除，不产生模块请求）。
 * @module dsh-plugin-zn-agent-loop-system/client
 */

// 类型引入：把 layout / sidebar 的插槽表声明合并进来，register/inject 的调用点才过得了编译。
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { Context } from '@deepseek-ai/cordis'
import React from 'react'
import { LOCALE_NAMESPACE, NAMESPACE, PANEL_ID } from './constants.ts'
import { en, zh, type LocaleKey } from './locales.ts'
import { injectStyles } from './styles.ts'
import { WorkbenchPage, setHostActions } from './workbench.tsx'

/** 声明本插件的 locale 字典命名空间，让 `PropsLocale` 给出带类型的 `t`。 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 工作台各入口的文案。 */
    znLoop: LocaleKey
  }
}

/** 依赖的服务：slots、locale 就绪后本插件才会加载。 */
export const inject = ['slots', 'locale']

/** 插槽注册的窄化签名：main 面板的 register 选项类型带着宿主内部的泛型，照参考插件只声明用到的形状。 */
interface SlotsFace {
  inject(name: string, setup: () => unknown): unknown
  register(options: Record<string, unknown>, occupant: (props: unknown) => React.ReactNode): () => void
}

interface UiWorkspaceFace {
  /** 切到某个会话（内部会切回会话区）。 */
  openSession(sessionId: string): void
}

interface LayoutFace {
  selectPanel(panelId: string | null): void
}

interface ContextMenusFace {
  register(contribution: {
    readonly id: string
    readonly target: 'workspace'
    readonly order: number
    resolve(): readonly { readonly id: string; readonly label: string; run: () => void }[]
  }): () => void
}

/** 主区面板的切换能力：菜单和侧栏按钮都要用它。 */
let layoutFace: LayoutFace | null = null

function openWorkbench(): void {
  layoutFace?.selectPanel(PANEL_ID)
}

export function apply(ctx: Context): void {
  const tBind = ctx.locale.bind(LOCALE_NAMESPACE)
  ctx.effect(() => ctx.locale.register(LOCALE_NAMESPACE, { zh, en }), `${NAMESPACE}: dictionaries`)
  // 样式表挂在 effect 上：插件停用时清理函数会移除样式节点。
  ctx.effect(() => injectStyles())
  ctx.effect(() => () => setHostActions(null))

  // 主区面板「Loop 工作台」
  const slots = ctx.slots as unknown as SlotsFace
  slots.inject('main', () =>
    slots.register({ name: 'main', key: PANEL_ID, locale: LOCALE_NAMESPACE }, (props: unknown) => <WorkbenchPage {...(props as { t: (key: string) => string })} />),
  )

  // 侧栏底部的入口按钮
  ctx.slots.inject('sidebar.footer.action', () =>
    ctx.slots.register({ name: 'sidebar.footer.action', id: NAMESPACE, order: 20, locale: LOCALE_NAMESPACE }, SidebarAction),
  )

  // 工作区菜单里的入口，以及「打开子会话」要用的宿主动作。
  // 注意：inject 回调在服务可用时才执行，服务面必须在这里取。
  ctx.inject(['uiWorkspace', 'layout', 'contextMenus'], (scope: Context) => {
    const raw = scope as unknown as { get?(key: string): unknown }
    const uiWorkspace = raw.get?.('uiWorkspace') as UiWorkspaceFace | undefined
    const layout = raw.get?.('layout') as LayoutFace | undefined
    const contextMenus = raw.get?.('contextMenus') as ContextMenusFace | undefined
    layoutFace = layout ?? null
    if (uiWorkspace !== undefined) {
      setHostActions({ openSession: (sessionId) => uiWorkspace.openSession(sessionId) })
      ctx.effect(() => () => setHostActions(null), `${NAMESPACE}: host actions`)
    }
    if (contextMenus !== undefined) {
      ctx.effect(
        () =>
          contextMenus.register({
            id: 'znloop.open',
            target: 'workspace',
            order: 11,
            resolve: () => [{ id: 'znloop.open', label: tBind('menuOpen'), run: openWorkbench }],
          }),
        `${NAMESPACE}: workspace menu`,
      )
    }
  })
}

type SidebarActionProps = { readonly wide: boolean } & PropsLocale<typeof LOCALE_NAMESPACE>

/** 侧栏底部按钮：展开态是一整行，收起态只剩图标，所以收起时也要有无障碍名称。 */
export function SidebarAction(props: SidebarActionProps): React.ReactElement {
  return (
    <button type="button" className={props.wide ? 'znloop-foot' : 'znloop-foot znloop-foot-rail'} aria-label={props.t('sidebar')} onClick={openWorkbench}>
      <span aria-hidden="true">🔁</span>
      {props.wide && <span>{props.t('sidebar')}</span>}
    </button>
  )
}
