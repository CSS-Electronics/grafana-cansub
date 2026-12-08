// Writes THIRD_PARTY_NOTICES.md: name, version, licence and licence text of every
// package bundled into dist/ (run after changing dependencies: npm run notices).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BUNDLED = [
  '@csselectronics/websocket-client',
  '@csselectronics/rest-client',
  '@csselectronics/can-types',
  '@csselectronics/can-decode',
  '@csselectronics/can-pipeline',
  '@csselectronics/can-tp',
  '@preact/signals-core',
  'js-sdsl',
];

const sections = BUNDLED.map((name) => {
  const dir = join('node_modules', name);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const file = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].map((f) => join(dir, f)).find((f) => existsSync(f));
  if (!file) {
    throw new Error(`${name} has no LICENSE file`);
  }
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
  const licence = pkg.license.startsWith('SEE LICENSE') ? 'CANsub SDK licence (text below)' : pkg.license;
  return `## ${name} ${pkg.version}\n\nLicence: ${licence}\n\n\`\`\`text\n${text}\n\`\`\`\n`;
});

writeFileSync(
  'THIRD_PARTY_NOTICES.md',
  `# Third-party notices\n\nThe plugin bundles these packages. The CANsub SDK packages under the CANsub SDK licence ` +
    `(\`@csselectronics/can-decode\`, \`@csselectronics/can-pipeline\`, \`@csselectronics/can-tp\`) may only be used with CSS Electronics hardware.\n\n` +
    sections.join('\n')
);
console.log(`THIRD_PARTY_NOTICES.md: ${BUNDLED.length} packages`);
