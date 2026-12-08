// Gives a deployed plugin.json a unique dev version (e.g. 1.0.0-dev.20261208173000).
// Grafana loads module.js?_cache=<version>, so browsers fetch the new build instead of a
// cached one. Grafana reads the version at startup: restart it after stamping.
// Usage: node scripts/stamp-dev-version.mjs <path to deployed plugin.json>
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('Usage: node scripts/stamp-dev-version.mjs <plugin.json>');
  process.exit(1);
}
const plugin = JSON.parse(readFileSync(file, 'utf8'));
const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
plugin.info.version = `${plugin.info.version.split('-')[0]}-dev.${stamp}`;
writeFileSync(file, JSON.stringify(plugin, null, 2) + '\n');
console.log(`Plugin version: ${plugin.info.version}`);
