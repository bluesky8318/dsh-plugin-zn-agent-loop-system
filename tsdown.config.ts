import { defineConfig } from 'tsdown'

/**
 * tsdown 只做转译与打包，类型检查由 `pnpm typecheck` 负责。
 *
 * 宿主半边打成 ESM：dependencies 留在外部，装进 profile 时由包管理器解析。
 * 客户端半边打成浏览器模块：`__ModuleLoader__.load` 握手格式、CJS 输出，
 * externals 只留 react（由浏览器模块表提供），其余一律内联。
 */
const NAME = 'dsh-plugin-zn-agent-loop-system'

const host = {
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  dts: true,
  clean: true,
  fixedExtension: false,
}

const CLIENT_EXTERNALS = ['react', 'react/jsx-runtime']

const client = {
  name: NAME,
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  dts: false,
  clean: false,
  sourcemap: true,
  external: CLIENT_EXTERNALS,
  noExternal: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
  },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: "${NAME}", factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

export default defineConfig([host, client])
