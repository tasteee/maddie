import { defineConfig } from 'vite';

// `pnpm build:mcp` bundles the MCP server, with Maddie's core, into one file Node runs with no install:
// mcp/dist/maddie-mcp.mjs. The Demo workflow also publishes it at <pages>/mcp/maddie-mcp.mjs.
export default defineConfig({
  publicDir: false,
  build: {
    ssr: 'mcp/main.mjs',
    outDir: 'mcp/dist',
    emptyOutDir: true,
    target: 'node20',
    minify: false,
    rollupOptions: {
      // Only the chord-pattern engine needs this, and no MCP tool uses it.
      external: ['@tasteee/scaled'],
      output: { entryFileNames: 'maddie-mcp.mjs', inlineDynamicImports: true, banner: '#!/usr/bin/env node' },
    },
  },
  ssr: { target: 'node', noExternal: true },
});
