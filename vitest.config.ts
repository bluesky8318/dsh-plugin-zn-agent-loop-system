import { defineConfig } from 'vitest/config'

/**
 * 默认环境是 node：引擎与执行器不需要 DOM。
 * 需要浏览器的组件测试在自己的 spec 第一行写 `// @vitest-environment jsdom`。
 * 测试直接从源码相对路径导入内部实现，不为测试扩大包的公开 API。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.spec.{ts,tsx}'],
  },
})
