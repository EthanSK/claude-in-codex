import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureRoute } from '../scripts/configure-route.js';
import { spawnSync } from 'node:child_process';

function isolatedInstaller(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-installer-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const scripts = path.join(directory, 'scripts');
  const bin = path.join(directory, 'bin');
  const home = path.join(directory, 'test-home');
  fs.mkdirSync(scripts);
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  for (const name of ['install.sh', 'uninstall.sh', 'configure-route.js']) {
    const source = fs.readFileSync(new URL(`../scripts/${name}`, import.meta.url), 'utf8');
    fs.writeFileSync(path.join(scripts, name), source.replace(/\$HOME\b/g, '$TEST_INSTALLER_HOME')); // Redirect script paths in the test copy without changing HOME or touching the user's service/config.
  }
  for (const [name, script] of Object.entries({ npm: 'exit 0', claude: 'echo "fake Claude"', launchctl: '[ "$1" != print ]', lsof: 'exit 1', curl: 'exit 0', sleep: 'exit 0' })) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  const config = path.join(home, '.codex/config.toml');
  const run = (name, env = {}, args = []) => spawnSync('/bin/bash', [path.join(scripts, name), ...args], { env: { ...process.env, TEST_INSTALLER_HOME: home, PATH: `${bin}:${process.env.PATH}`, ...env }, encoding: 'utf8', timeout: 5000 });
  const packaged = () => {
    const dependency = path.join(directory, 'node_modules/ws/package.json');
    fs.mkdirSync(path.dirname(dependency), { recursive: true });
    fs.writeFileSync(dependency, '{}');
    fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\nexit 91\n');
    return run('install.sh', {}, ['--packaged', process.execPath, path.join(bin, 'claude')]);
  };
  return { config, run, home, bin, packaged };
}

test('packaged setup needs no npm and leaves an existing service alone', (t) => {
  const installer = isolatedInstaller(t);
  const result = installer.packaged();
  assert.equal(result.status, 0, result.stderr);
  const plist = path.join(installer.home, 'Library/LaunchAgents/com.codex-claude-bridge.plist');
  const before = fs.readFileSync(plist, 'utf8');
  assert.ok(before.includes(process.execPath));
  assert.match(fs.readFileSync(installer.config, 'utf8'), /127\.0\.0\.1:18787/);
  assert.notEqual(installer.packaged().status, 0);
  assert.equal(fs.readFileSync(plist, 'utf8'), before);
});

test('packaged setup works before Claude is installed and discovers a later install', (t) => {
  const installer = isolatedInstaller(t);
  fs.unlinkSync(path.join(installer.bin, 'claude'));
  const result = installer.packaged();
  assert.equal(result.status, 0, result.stderr);
  const configPath = path.join(installer.home, '.codex-claude-bridge/config.json');
  const before = fs.readFileSync(configPath, 'utf8');
  assert.equal(JSON.parse(before).claudePath, 'claude');
  const plist = fs.readFileSync(path.join(installer.home, 'Library/LaunchAgents/com.codex-claude-bridge.plist'), 'utf8');
  assert.ok(plist.includes(installer.bin));
  fs.writeFileSync(path.join(installer.bin, 'claude'), '#!/bin/sh\necho ready\n', { mode: 0o755 });
  const ready = spawnSync('claude', ['--version'], { env: { PATH: installer.bin }, encoding: 'utf8' });
  assert.equal(ready.status, 0);
  assert.equal(ready.stdout.trim(), 'ready');
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('failed packaged setup leaves its original Codex route and can retry', (t) => {
  const installer = isolatedInstaller(t);
  const original = 'model = "gpt-test"\n';
  fs.writeFileSync(installer.config, original);
  const health = path.join(installer.bin, 'curl');
  fs.writeFileSync(health, '#!/bin/sh\nexit 1\n');
  const failed = installer.packaged();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /bridge didn't start/);
  assert.equal(fs.readFileSync(installer.config, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(installer.home, 'Library/LaunchAgents/com.codex-claude-bridge.plist')), false);
  fs.writeFileSync(health, '#!/bin/sh\nexit 0\n');
  assert.equal(installer.packaged().status, 0);
});

test('reinstalling on a different port updates only the managed Codex route', (t) => {
  const installer = isolatedInstaller(t);
  fs.writeFileSync(installer.config, 'openai_base_url = "http://127.0.0.1:18787/backend-api/codex" # codex-claude-bridge\nmodel = "gpt-test"\n');
  const result = installer.run('install.sh', { CODEX_CLAUDE_BRIDGE_PORT: '18888' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(installer.home, '.codex-claude-bridge/config.json'))).port, 18888);
  assert.equal(fs.readFileSync(installer.config, 'utf8'), 'openai_base_url = "http://127.0.0.1:18888/backend-api/codex" # codex-claude-bridge\nmodel = "gpt-test"\n');
});

test('uninstall restores the direct route even when the bridge line is the entire config', (t) => {
  const installer = isolatedInstaller(t);
  fs.writeFileSync(installer.config, 'openai_base_url = "http://127.0.0.1:18787/backend-api/codex" # codex-claude-bridge\n');
  const result = installer.run('uninstall.sh');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(installer.config, 'utf8'), '');
});

// Reproduce this M1's selected custom provider without touching its real config.
test('custom ChatGPT provider installs and uninstalls without losing unrelated settings', (t) => {
  const installer = isolatedInstaller(t);
  const original = 'model_provider = "openai-custom"\nmodel = "gpt-test"\n[model_providers."openai-custom"]\nname = "OpenAI"\nbase_url = "https://chatgpt.com/backend-api/codex" # owner choice\nwire_api = "responses"\n';
  fs.writeFileSync(installer.config, original);
  assert.equal(installer.run('install.sh').status, 0);
  assert.match(fs.readFileSync(installer.config, 'utf8'), /base_url = "http:\/\/127.0.0.1:18787/);
  assert.equal(installer.run('uninstall.sh').status, 0);
  assert.equal(fs.readFileSync(installer.config, 'utf8'), original);
});

test('custom non-ChatGPT endpoints are rejected before service installation', (t) => {
  const installer = isolatedInstaller(t);
  const original = 'model_provider = "private"\n[model_providers.private]\nbase_url = "https://example.test/private"\n';
  fs.writeFileSync(installer.config, original);
  assert.notEqual(installer.run('install.sh').status, 0);
  assert.equal(fs.readFileSync(installer.config, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(installer.home, 'Library/LaunchAgents/com.codex-claude-bridge.plist')), false);
});

test('uninstall restores a managed provider even after selecting another provider', () => {
  const original = 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://chatgpt.com/backend-api/codex"\n';
  const installed = configureRoute(original, 'http://127.0.0.1:18787/backend-api/codex');
  assert.equal(configureRoute(installed.replace('model_provider = "custom"', 'model_provider = "openai"'), '', true), original.replace('model_provider = "custom"', 'model_provider = "openai"'));
});
