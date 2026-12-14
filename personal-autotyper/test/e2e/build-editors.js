#!/usr/bin/env node
// Bundles fixtures/editors.jsx (Lexical, Slate, ProseMirror, Quill, Draft.js, React) for the editor tests.
// Needs the dev dependencies: npm install
'use strict';
const path = require('path');

let esbuild;
try {
  esbuild = require('esbuild');
} catch (e) {
  console.error('esbuild is not installed. Run "npm install" in personal-autotyper first.');
  process.exit(1);
}

const here = __dirname;
esbuild
  .build({
    entryPoints: [path.join(here, 'fixtures', 'editors.jsx')],
    outfile: path.join(here, 'fixtures', 'editors.bundle.js'),
    bundle: true,
    minify: true,
    format: 'iife',
    target: 'chrome110',
    loader: { '.jsx': 'jsx' },
    define: { 'process.env.NODE_ENV': '"production"', global: 'window' },
    // Lets the bundle resolve packages installed elsewhere (NODE_PATH), not only in ./node_modules.
    nodePaths: (process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean),
    logLevel: 'warning',
  })
  .then(() => console.log('Built test/e2e/fixtures/editors.bundle.js'))
  .catch(() => process.exit(1));
