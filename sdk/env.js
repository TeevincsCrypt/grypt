// Side-effect module: loads ./.env (KEY=VALUE lines) into process.env
// without overriding variables that are already set. Import it first.

import fs from 'node:fs';
import path from 'node:path';

const file = path.resolve(process.env.GRYPT_ENV_FILE ?? '.env');
if (fs.existsSync(file)) {
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith('#')) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
