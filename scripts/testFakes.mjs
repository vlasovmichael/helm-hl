// Тесты с подменой зависимостей через загрузчики. Обычный прогон их пропускает, поэтому они
// идут вторым шагом npm test. Файлы и флаги находятся сами: новый такой тест не забыть.

import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

const flagPattern = /process\.env\.(\w+_FAKE_DEPS)/g;
const files = [];
const env = { ...process.env };

for (const name of readdirSync('tests').filter((entry) => entry.endsWith('.test.js'))) {
  const flags = [...readFileSync(`tests/${name}`, 'utf-8').matchAll(flagPattern)];
  if (flags.length === 0) continue;
  files.push(`tests/${name}`);
  for (const [, flag] of flags) env[flag] = '1';
}

const loaders = readdirSync('tests/helpers')
  .filter((name) => name.endsWith('-loader.mjs'))
  .flatMap((name) => ['--experimental-loader', `./tests/helpers/${name}`]);

spawn(process.execPath, ['--no-warnings', ...loaders, '--test', ...files], { stdio: 'inherit', env })
  .on('exit', (code) => { process.exitCode = code ?? 1; });
