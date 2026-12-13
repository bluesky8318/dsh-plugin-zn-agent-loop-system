/**
 * Loop 工作台的样式表：一个 <style> 节点，全部规则在下面。
 *
 * 原则和参考插件一致：颜色只用 `--dsw-alias-*` 主题令牌，不写字面色值；
 * 圆角走 `--dsw-radius-*`；不写 `outline: none`。
 * 动效只用 CSS 过渡和关键帧，不引动画库；系统开了"减弱动态效果"就全部关掉。
 * 插槽组件拿不到自己的根节点，类名一律带 `znloop-` 前缀，保证全局唯一。
 * @module dsh-plugin-zn-agent-loop-system/client/styles
 */

import { NAMESPACE } from './constants.ts'

const CSS = `
/* ---- 骨架 ---- */
.znloop-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  font-family: inherit;
  font-size: 13px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
}

.znloop-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}

.znloop-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.znloop-domain {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
}

.znloop-domain select {
  font: inherit;
  color: inherit;
  padding: 2px 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}

.znloop-entries {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-left: auto;
}

.znloop-btn {
  font: inherit;
  padding: 4px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}

.znloop-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.znloop-btn:disabled { opacity: .5; cursor: not-allowed; }

.znloop-btn-primary {
  border-color: transparent;
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-on-color);
}

.znloop-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-state-business-primary); filter: brightness(1.08); }

.znloop-btn-danger { color: var(--dsw-alias-label-error); }
.znloop-btn-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }

.znloop-entry {
  font: inherit;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  white-space: nowrap;
}

.znloop-entry.is-on {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-state-success-primary);
  cursor: pointer;
}

.znloop-entry.is-on:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znloop-entry.is-concept {
  border-style: dashed;
  color: var(--dsw-alias-label-tertiary);
  background: transparent;
}

.znloop-problems {
  padding: 6px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
}

.znloop-problems p { margin: 2px 0; }

.znloop-notice {
  padding: 6px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
  animation: znloop-emerge .25s ease-out;
}

.znloop-notice.is-bad { color: var(--dsw-alias-label-error); }

.znloop-empty {
  flex: 1;
  display: grid;
  place-items: center;
  color: var(--dsw-alias-label-tertiary);
}

.znloop-body {
  flex: 1;
  display: flex;
  min-height: 0;
}

/* ---- 左栏：运行件 ---- */
.znloop-runs {
  width: 216px;
  flex: none;
  overflow: auto;
  padding: 8px;
  border-right: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.znloop-runs-head {
  padding: 4px 8px 8px;
  color: var(--dsw-alias-label-tertiary);
}

.znloop-run {
  display: grid;
  grid-template-columns: 10px auto 1fr;
  align-items: center;
  gap: 8px;
  font: inherit;
  text-align: left;
  padding: 7px 8px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.znloop-run:hover { background: var(--dsw-alias-interactive-bg-hover); }
.znloop-run.is-current { background: var(--dsw-alias-bg-layer-2); }
.znloop-run-id { font-variant-numeric: tabular-nums; }
.znloop-run-status { color: var(--dsw-alias-label-tertiary); text-align: right; }

.znloop-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-skeleton);
}

.znloop-dot-running { background: var(--dsw-alias-state-business-primary); animation: znloop-blink 1.2s ease-in-out infinite; }
.znloop-dot-waiting_human { background: var(--dsw-alias-state-warn-primary); animation: znloop-blink 1.2s ease-in-out infinite; }
.znloop-dot-done { background: var(--dsw-alias-state-success-primary); }
.znloop-dot-closed { background: var(--dsw-alias-label-tertiary); }
.znloop-dot-failed { background: var(--dsw-alias-state-error-primary); }
.znloop-dot-cancelled { background: var(--dsw-alias-label-tertiary); }

/* ---- 主区 ---- */
.znloop-main {
  flex: 1;
  min-width: 0;
  overflow: auto;
  padding: 14px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.znloop-run-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.znloop-run-meta,
.znloop-run-tools { color: var(--dsw-alias-label-tertiary); }
.znloop-run-tools { margin-left: auto; display: flex; gap: 8px; }

.znloop-badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}

.znloop-badge-running { color: var(--dsw-alias-state-business-primary); }
.znloop-badge-waiting_human { background: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-label-on-color); }
.znloop-badge-done { background: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-label-on-color); }
.znloop-badge-failed,
.znloop-badge-rejected { color: var(--dsw-alias-label-error); }
.znloop-badge-gate { border: 1px solid var(--dsw-alias-state-warn-primary); }

.znloop-reason {
  margin: -6px 0 0;
  color: var(--dsw-alias-label-secondary);
}

/* ---- 流水线 ---- */
.znloop-line {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.znloop-stages {
  display: flex;
  align-items: stretch;
}

.znloop-stage {
  flex-basis: 0;
  min-width: 0;
  padding: 6px 6px 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-left: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.znloop-stage:first-child { border-left: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md) 0 0 var(--dsw-radius-md); }
.znloop-stage:last-child { border-radius: 0 var(--dsw-radius-md) var(--dsw-radius-md) 0; }
.znloop-stage.is-active { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-bg-layer-1); }
.znloop-stage.is-waiting { border-color: var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-layer-1); }
.znloop-stage.is-done { background: var(--dsw-alias-bg-layer-1); }

.znloop-stage-head {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.znloop-stage-no { margin-right: 4px; color: var(--dsw-alias-label-tertiary); }
.znloop-stage.is-active .znloop-stage-no { color: var(--dsw-alias-state-business-primary); }

.znloop-stations {
  display: flex;
  gap: 4px;
}

.znloop-st {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  font: inherit;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.znloop-st-box {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  box-sizing: border-box;
  border: 1px dashed var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-tertiary);
  font-weight: 700;
  transition: background-color .3s ease, border-color .3s ease, color .3s ease;
}

.znloop-st-gate .znloop-st-box { border-radius: 50%; }

.znloop-st-name {
  width: 100%;
  font-size: 11px;
  line-height: 1.25;
  color: var(--dsw-alias-label-tertiary);
  text-align: center;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.znloop-st:hover .znloop-st-name { color: var(--dsw-alias-label-primary); }
.znloop-st.is-selected .znloop-st-box { box-shadow: 0 0 0 2px var(--dsw-alias-border-selected); }

.znloop-st-arrived .znloop-st-box {
  border-style: solid;
  border-color: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-state-business-primary);
  animation: znloop-pop .35s ease-out;
}

.znloop-st-running .znloop-st-box {
  border-style: solid;
  border-color: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-state-business-primary);
  animation: znloop-pulse 1.4s ease-in-out infinite;
}

.znloop-st-produced .znloop-st-box,
.znloop-st-confirming .znloop-st-box {
  border-style: solid;
  border-color: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-state-business-primary);
}

.znloop-st-produced .znloop-st-box { animation: znloop-pop .4s ease-out; }

.znloop-st-waiting_human .znloop-st-box {
  border-style: solid;
  border-color: var(--dsw-alias-state-warn-primary);
  background: var(--dsw-alias-state-warn-primary);
  color: var(--dsw-alias-label-on-color);
  animation: znloop-pop .4s ease-out, znloop-breathe 1.8s ease-in-out .4s infinite;
}

.znloop-st-done .znloop-st-box {
  border-style: solid;
  border-color: var(--dsw-alias-state-success-primary);
  background: var(--dsw-alias-state-success-primary);
  color: var(--dsw-alias-label-on-color);
  animation: znloop-pop .35s ease-out;
}

.znloop-st-failed .znloop-st-box {
  border-style: solid;
  border-color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-on-color);
}

.znloop-st-rejected .znloop-st-box {
  border-style: solid;
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
  animation: znloop-flash 1.2s ease-in-out 2;
}

.znloop-st-skipped { opacity: .45; }

.znloop-st-activity {
  position: absolute;
  display: none;
}

.znloop-st-files i {
  font-style: normal;
  font-size: 10px;
  line-height: 1.3;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  max-width: 84px;
  overflow: hidden;
  text-overflow: ellipsis;
  animation: znloop-emerge .35s ease-out both;
}

/* 传送带：斜纹往右走，工件停 当前工位下方 */
.znloop-belt {
  position: relative;
  height: 38px;
  margin-top: 6px;
  overflow: hidden;
  border-top: 2px solid var(--dsw-alias-border-l2);
  border-bottom: 2px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}

.znloop-belt-stripes {
  position: absolute;
  inset: 0;
  background-image: repeating-linear-gradient(115deg, transparent 0 16px, var(--dsw-alias-border-l1) 16px 20px);
  background-size: 30px 100%;
  animation: znloop-belt 1.1s linear infinite;
}

.znloop-item {
  position: absolute;
  top: 5px;
  transform: translateX(-50%);
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-on-color);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: var(--dsw-elevation-panel);
  transition: left 900ms cubic-bezier(.65, 0, .35, 1);
}

.znloop-item-name { font-variant-numeric: tabular-nums; }

.znloop-item.is-backward {
  background: var(--dsw-alias-state-error-primary);
  animation: znloop-flash 1.5s ease-in-out 2;
}

/* ---- 人工闸门 ---- */
.znloop-gate {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-state-warn-primary);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  animation: znloop-emerge .3s ease-out;
}

.znloop-gate-ask { font-size: 16px; font-weight: 600; }
.znloop-gate-brief,
.znloop-gate-basis { margin: 0; color: var(--dsw-alias-label-secondary); }
.znloop-gate-basis { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }

.znloop-gate-input {
  font: inherit;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
  color: inherit;
  resize: vertical;
}

.znloop-gate-actions { display: flex; gap: 8px; }

/* ---- 下钻：交付线泳道 ---- */
.znloop-swim {
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
}

.znloop-swim-title { font-weight: 600; margin-bottom: 8px; }
.znloop-swim-team { margin-left: 8px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }

.znloop-swim-grid {
  display: grid;
  gap: 4px 6px;
  align-items: center;
}

.znloop-swim-head { border-bottom: 1px solid var(--dsw-alias-border-l1); }

.znloop-swim-col {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  padding-bottom: 4px;
}

.znloop-swim-col.is-gate { color: var(--dsw-alias-state-warn-primary); font-weight: 600; }

.znloop-swim-lane {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.znloop-swim-cell { display: flex; justify-content: center; }

.znloop-chip {
  font: inherit;
  font-size: 11px;
  width: 100%;
  padding: 3px 2px;
  border: 1px dashed var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.znloop-chip:hover { border-color: var(--dsw-alias-border-l2); }
.znloop-chip.is-selected { box-shadow: 0 0 0 2px var(--dsw-alias-border-selected); }
.znloop-chip-running { border-style: solid; border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-state-business-primary); }
.znloop-chip-waiting_human { border-style: solid; background: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-label-on-color); }
.znloop-chip-done { border-style: solid; background: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-label-on-color); }
.znloop-chip-failed,
.znloop-chip-rejected { border-style: solid; border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-error); }

/* ---- 工位详情 ---- */
.znloop-detail {
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
}

.znloop-detail-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.znloop-detail-head h2 { margin: 0; font-size: 14px; }
.znloop-detail h3 { margin: 12px 0 6px; font-size: 12px; color: var(--dsw-alias-label-tertiary); font-weight: 600; }

.znloop-facts {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 4px 12px;
  margin: 0;
}

.znloop-facts dt { color: var(--dsw-alias-label-tertiary); }
.znloop-facts dd { margin: 0; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

.znloop-activity,
.znloop-step-error,
.znloop-brief { margin: 8px 0 0; color: var(--dsw-alias-label-secondary); }
.znloop-step-error { color: var(--dsw-alias-label-error); }

.znloop-files,
.znloop-checks,
.znloop-history { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; }

.znloop-files li { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }

.znloop-link {
  font: inherit;
  padding: 0;
  border: 0;
  background: none;
  color: var(--dsw-alias-state-business-primary);
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.znloop-link:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; text-decoration: none; }

.znloop-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.znloop-path { color: var(--dsw-alias-label-tertiary); word-break: break-all; }

.znloop-checks li { display: grid; grid-template-columns: 16px max-content 1fr; gap: 8px; align-items: baseline; }
.znloop-checks .is-pass .znloop-check-mark { color: var(--dsw-alias-state-success-primary); }
.znloop-checks .is-fail .znloop-check-mark { color: var(--dsw-alias-label-error); }
.znloop-check-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.znloop-check-detail { color: var(--dsw-alias-label-secondary); word-break: break-word; }

.znloop-history li { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
.znloop-history-detail { color: var(--dsw-alias-label-secondary); word-break: break-word; }
.znloop-detail > .znloop-link { margin-top: 12px; }

/* ---- 文件查看 ---- */
.znloop-viewer {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  padding: 32px;
  background: var(--dsw-alias-bg-mask-2);
}

.znloop-viewer-body {
  display: flex;
  flex-direction: column;
  width: min(880px, 100%);
  max-height: 100%;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-elevation-panel);
  overflow: hidden;
}

.znloop-viewer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}

.znloop-viewer-text {
  margin: 0;
  padding: 12px 14px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}

.znloop-viewer-body .znloop-brief { margin: 0; padding: 0 14px 10px; }

/* ---- 侧栏底部入口 ---- */
.znloop-foot {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  box-sizing: border-box;
  width: 100%;
  height: 42px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
  cursor: pointer;
}

.znloop-foot:hover { background: var(--dsw-alias-interactive-bg-hover); }

/* 收起态：36x36 的方钮，和侧栏里其它控件同尺寸 */
.znloop-foot-rail {
  width: 36px;
  height: 36px;
  padding: 0;
}

/* ---- 关键帧 ---- */
@keyframes znloop-spin { to { transform: rotate(360deg); } }

@keyframes znloop-pop {
  0% { transform: scale(.6); opacity: .4; }
  60% { transform: scale(1.12); opacity: 1; }
  100% { transform: scale(1); opacity: 1; }
}

@keyframes znloop-pulse {
  0%, 100% { box-shadow: 0 0 0 0 var(--dsw-alias-state-business-primary); }
  50% { box-shadow: 0 0 0 7px transparent; }
}

@keyframes znloop-breathe {
  0%, 100% { filter: brightness(1); }
  50% { filter: brightness(1.15); }
}

@keyframes znloop-belt { to { background-position: 30px 0; } }

@keyframes znloop-emerge {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: none; }
}

@keyframes znloop-flash {
  0%, 100% { filter: none; }
  25%, 75% { filter: brightness(1.5) saturate(1.6); }
}

@keyframes znloop-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: .35; }
}

.znloop-spinner {
  width: 14px;
  height: 14px;
  box-sizing: border-box;
  border: 2px solid var(--dsw-alias-bg-mask-3);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: znloop-spin .8s linear infinite;
}

/* 系统开了"减弱动态效果"：动效全停，只留最终状态 */
@media (prefers-reduced-motion: reduce) {
  .znloop-root *,
  .znloop-root *::before,
  .znloop-root *::after {
    animation: none !important;
    transition: none !important;
  }
}
`

export function injectStyles(): () => void {
  const node = document.createElement('style')
  node.dataset.znLoopStyle = NAMESPACE
  node.textContent = CSS
  document.head.append(node)
  return () => {
    node.remove()
  }
}
