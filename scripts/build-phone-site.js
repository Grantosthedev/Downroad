// Builds the page phones open, from the same files the Mac app uses. Deployed next to the website by pages.yml.
const fs = require('fs');
const path = require('path');
const { buildPhoneIndex } = require('../src/phone-access');

const source = path.join(__dirname, '../src/renderer');
const target = path.resolve(process.argv[2] || path.join(__dirname, '../docs/phone'));
const MAC_ONLY = new Set(['index.html', 'sentry-renderer.js', 'phone/bridge.html', 'phone/bridge.js']);

require('./build-phone-link');

fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(source, target, {
  recursive: true,
  filter: file => !MAC_ONLY.has(path.relative(source, file)) && path.basename(file) !== '.DS_Store',
});
fs.writeFileSync(path.join(target, 'index.html'), buildPhoneIndex(fs.readFileSync(path.join(source, 'index.html'), 'utf8')));
console.log(`Phone page built in ${target}`);
