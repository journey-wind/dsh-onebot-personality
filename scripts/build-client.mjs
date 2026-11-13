#!/usr/bin/env node
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { name } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
// DSH serves ./client as a lazy ModuleLoader factory, not a native ESM entry.
// React identity belongs to the shell. Only browser-safe config/schema code is inlined.
const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/client/index.tsx'],
  outfile: 'dist/client.js',
  bundle: true,
  platform: 'browser',
  target: ['es2022'],
  format: 'cjs',
  jsx: 'automatic',
  sourcemap: true,
  metafile: true,
  loader: { '.css': 'text' },
  external: ['react', 'react/jsx-runtime'],
  define: { 'process.env.NODE_ENV': '"production"' },
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory:(require)=>{var module={exports:{}};var exports=module.exports;` },
  footer: { js: 'return module.exports;}});' },
});
const forbidden = Object.keys(result.metafile.inputs).filter(path =>
  /(?:^|[/\\])(?:ws|react|react-dom)[/\\]|src[/\\](?:runtime|storage|onebot|memory)[/\\]/.test(path));
if (forbidden.length) throw new Error(`Host code or a second React leaked into the client: ${forbidden.join(', ')}`);
console.log(`Built ${name} Web configuration factory (${result.metafile.outputs['dist/client.js']?.bytes ?? '?'} bytes)`);
