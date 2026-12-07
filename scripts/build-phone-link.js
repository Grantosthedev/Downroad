const esbuild = require('esbuild');
const path = require('path');

const source = path.join(__dirname, '../src/phone-link');

esbuild.buildSync({
  entryPoints: { link: path.join(source, 'page.js'), bridge: path.join(source, 'bridge.js') },
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: 'safari16',
  outdir: path.join(__dirname, '../src/renderer/phone'),
  logLevel: 'info',
});
