#!/usr/bin/env node
// Make the built CLI executable on macOS and Linux. Windows does not use the executable bit;
// npm creates a .cmd shim for the bin there instead.
import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist', 'cli.js');
if (process.platform !== 'win32' && existsSync(cli)) {
  chmodSync(cli, 0o755);
}
