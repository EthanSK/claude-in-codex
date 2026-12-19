import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const neon = {
  slug: 'gemini-4-neon', displayName: 'Gemini 4 Neon', antigravityModel: 'gemini-4-neon',
};

const bridgeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-neon-config-'));
process.env.CODEX_CLAUDE_BRIDGE_HOME = bridgeHome;
after(() => fs.rmSync(bridgeHome, { recursive: true, force: true }));

test('Gemini is a default while explicit provider choices and legacy opt-ins remain intact', async () => {
  const { loadModels } = await import('../src/config.js');
  const { mergeCatalog } = await import('../src/catalog.js');
  const defaults = loadModels();
  const file = path.join(bridgeHome, 'config.json');
  try {
    assert.equal(defaults.filter((model) => model.slug === neon.slug).length, 1);
    fs.writeFileSync(file, JSON.stringify({ antigravityModels: [neon] }));
    assert.deepEqual(loadModels(), [...defaults.filter((model) => !model.antigravityModel), neon]);
    const catalog = mergeCatalog({ models: loadModels() }, { contextWindow: () => null }, []);
    const listed = catalog.find((m) => m.slug === neon.slug);
    assert.deepEqual(listed.supported_reasoning_levels.map(({ effort }) => effort), ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(listed.service_tiers, []);
    assert.deepEqual(listed.input_modalities, ['text', 'image']);
    assert.equal(listed.shell_type, 'shell_command');
    fs.writeFileSync(file, JSON.stringify({ antigravityModels: [] }));
    assert.ok(!loadModels().some((model) => model.antigravityModel));
    const custom = defaults.filter((model) => !model.antigravityModel);
    fs.writeFileSync(file, JSON.stringify({ models: custom }));
    assert.deepEqual(loadModels(), custom);
    fs.writeFileSync(file, JSON.stringify({ antigravityModels: null }));
    assert.throws(loadModels, /Expected a model list/);
    fs.writeFileSync(file, JSON.stringify({ antigravityModels: [{ ...neon, claudeModel: 'opus' }] }));
    assert.throws(loadModels, /exactly one claudeModel or antigravityModel/);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('missing Gemini installation gives setup help and a later PATH install works on the same bridge', async (t) => {
  const { createBridge } = await import('../src/server.js');
  const { DEFAULTS } = await import('../src/config.js');
  const { State } = await import('../src/state.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-neon-later-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const previous = ['HOME', 'PATH', 'FAKE_AGY_SCENARIO'].map((key) => [key, process.env[key]]);
  process.env.HOME = home;
  process.env.PATH = `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
  process.env.FAKE_AGY_SCENARIO = 'simple-reply';
  const state = new State(path.join(home, 'state.json'));
  const { server } = createBridge({ ...DEFAULTS, logLevel: 'error', antigravityPath: 'agy',
    upstream: 'http://127.0.0.1:1/backend-api/codex' }, state);
  t.after(() => {
    server.closeAllConnections(); server.close(); state.flush();
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const send = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/backend-api/codex/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'later-neon-install' },
      body: JSON.stringify({ model: neon.slug, reasoning: { effort: 'low' },
        tools: [{ type: 'function', name: 'echo', parameters: { type: 'object', properties: {} } }], input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      ] }),
    });
    return response.text();
  };
  const missing = await send();
  assert.match(missing, /Antigravity CLI isn't installed/);
  assert.match(missing, /https:\/\/antigravity.google\/docs\/getting-started\//);
  assert.match(missing, /response.completed/);
  assert.deepEqual(state.data.sessions, {});
  fs.copyFileSync(fileURLToPath(new URL('./fixtures/fake-agy.js', import.meta.url)), path.join(bin, 'agy'));
  fs.chmodSync(path.join(bin, 'agy'), 0o755);
  assert.match(await send(), /Gemini is ready/);
  fs.chmodSync(path.join(bin, 'agy'), 0o600);
  const permissionFailure = await send();
  assert.match(permissionFailure, /response.failed/);
  assert.match(permissionFailure, /configured path and permissions/);
  assert.doesNotMatch(permissionFailure, /isn't installed/);
});

function runAdapter(scenario, expectedStatus = 0, extraInput = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-neon-'));
  const resume = 'agy-8ec454da-f0d0-48bf-b487-429d0d2005fa';
  try {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../src/antigravityAdapter.js', import.meta.url))], {
      cwd: home,
      env: {
        ...process.env,
        PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        HOME: home,
        GEMINI_API_KEY: 'sentinel',
        FAKE_AGY_SCENARIO: scenario,
      },
      input: JSON.stringify({
        agy: fileURLToPath(new URL('./fixtures/fake-agy.js', import.meta.url)),
        model: neon.antigravityModel, effort: 'low', planMode: true, resume,
        system: 'system notes',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'image-data' } }],
        tools: ['echo'], mcpServers: [],
        ...extraInput,
      }) + '\n',
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status, expectedStatus, run.stdout + run.stderr);
    return run.stdout.trim().split('\n').map(JSON.parse);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('Antigravity resumes without replay, maps attachments and grants only current Codex tools once', () => {
  const events = runAdapter('');
  assert.deepEqual(events.filter((e) => e.type === 'stream_event').map((e) => e.event.delta), [
      { type: 'thinking_delta', thinking: 'Thinking' },
      { type: 'text_delta', text: 'Verified' },
    ]);
  assert.equal(events.at(-1).session_id, 'agy-8ec454da-f0d0-48bf-b487-429d0d2005fa');
  assert.equal(events.at(-1).usage.output_tokens, 7);
});

test('Antigravity recognizes the observed wrapped MCP request and rejects unowned or ambiguous tools', () => {
  for (const scenario of ['wrapped-offered-tool', 'wrapped-foreign-server', 'wrapped-unoffered-tool',
    'wrapped-native-tool', 'wrapped-wrong-session', 'wrapped-missing-identity', 'wrapped-conflicting-identity']) {
    const events = runAdapter(scenario);
    assert.equal(events.at(-1).is_error, undefined, scenario);
    assert.equal(events.find((event) => event.event?.delta?.type === 'text_delta').event.delta.text,
      scenario === 'wrapped-offered-tool' ? 'Wrapped Codex tool approved once' : 'Unsupported tool declined');
  }
});

test('Antigravity reports current context, not aggregate work, and keeps provider totals separate', () => {
  for (const [scenario, used] of [['context-usage', 11392], ['context-usage-resume', 11488],
    ['context-usage-invalid', 11392], ['context-usage-overflow', 1048577], ['context-usage-compact', 3000]]) {
    const events = runAdapter(scenario, 0, { compact: scenario.endsWith('-compact') });
    const result = events.at(-1);
    const u = result.usage;
    assert.equal(u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens, used, scenario);
    assert.equal(result.modelUsage['gemini-4-neon'].contextWindow, 1048576, scenario);
    if (scenario === 'context-usage') {
      assert.equal(result.provider_usage.input_tokens, 19575);
      assert.equal(result.provider_usage.cache_read_input_tokens, 36265);
      assert.equal(result.provider_usage.output_tokens, 367, 'Thinking is already included in output');
    }
  }
});

test('Antigravity continues a reasoning-only turn once and sends the visible reply', () => {
  const events = runAdapter('reasoning-only');
  assert.deepEqual(events.filter((e) => e.event?.delta?.type === 'text_delta').map((e) => e.event.delta.text), ['Visible continuation']);
  assert.equal(events.at(-1).usage.input_tokens, 12);
  assert.equal(events.at(-1).usage.output_tokens, 4);
});

test('Antigravity continues a cancelled request when its only tool was denied', () => {
  const events = runAdapter('denied-tool');
  assert.deepEqual(events.filter((e) => e.event?.delta?.type === 'text_delta').map((e) => e.event.delta.text), ['Recovered after a denied tool']);
});

test('Antigravity reports an empty answer after an approved tool without replaying work', () => {
  const events = runAdapter('approved-tool', 1);
  assert.equal(events.at(-1).is_error, true);
  assert.match(events.at(-1).result, /stopped before giving a final reply/);
});

test('Antigravity switches providers and then compacts the same native session with pending tool output', async () => {
  const { createBridge } = await import('../src/server.js');
  const { DEFAULTS } = await import('../src/config.js');
  const { State } = await import('../src/state.js');
  const state = new State(path.join(bridgeHome, 'state.json'));
  const vars = ['FAKE_AGY_SCENARIO', 'HOME', 'PATH'];
  const envBefore = vars.map((key) => [key, process.env[key]]);
  process.env.FAKE_AGY_SCENARIO = 'compact';
  process.env.HOME = bridgeHome;
  process.env.PATH = [path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
  const { server } = createBridge({
    ...DEFAULTS, models: [neon], logLevel: 'error',
    antigravityPath: fileURLToPath(new URL('./fixtures/fake-agy.js', import.meta.url)),
  }, state);
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    async function compact(input) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/backend-api/codex/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'thread-id': 'checkpoint-thread' },
        body: JSON.stringify({ model: neon.slug, reasoning: { effort: 'low' }, input: [...input, { type: 'compaction_trigger' }] }),
      });
      const data = await res.text();
      const events = data.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)));
      const response = events.find((e) => e.type === 'response.completed')?.response;
      assert.ok(response, data);
      assert.deepEqual(response.output.map(({ type }) => type), ['compaction']);
      return response;
    }
    const response = await compact([
      { type: 'compaction', encrypted_content: 'ccb:v1:claude-session:previous-turn' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Remember checkpoint-token-389.' }] },
    ]);
    const sid = response.output[0].encrypted_content.split(':')[2];
    assert.match(sid, /^agy-/);
    assert.equal(state.ownerThread(sid), 'checkpoint-thread');
    assert.equal(state.ownerThread('claude-session'), null);
    const resumed = await compact([
      response.output[0],
      { type: 'function_call_output', call_id: 'last-call', output: `${'x'.repeat(12_000)}finished-tool-token-179` },
    ]);
    assert.equal(resumed.output[0].encrypted_content.split(':')[2], sid);
    assert.notEqual(resumed.output[0].encrypted_content, response.output[0].encrypted_content);
    assert.equal(fs.readFileSync(path.join(bridgeHome, 'antigravity-workspace', 'tool-output-received'), 'utf8'), 'finished-tool-token-179');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of envBefore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    state.flush();
  }
});


test('Antigravity requires a final answer after its last Codex tool handoff', async (t) => {
  const { createBridge } = await import('../src/server.js');
  const { DEFAULTS } = await import('../src/config.js');
  const { State } = await import('../src/state.js');
  const state = new State(path.join(bridgeHome, 'final-reply-state.json'));
  const { server } = createBridge({
    ...DEFAULTS, models: [neon], logLevel: 'error',
    antigravityPath: fileURLToPath(new URL('./fixtures/fake-agy.js', import.meta.url)),
  }, state);
  const envKeys = ['FAKE_AGY_SCENARIO', 'HOME', 'PATH'];
  const previousEnv = envKeys.map((name) => [name, process.env[name]]);
  process.env.HOME = bridgeHome;
  process.env.PATH = [path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
  t.after(async () => {
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await new Promise((resolve) => server.close(resolve));
    state.flush();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  async function turn(thread, input) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/backend-api/codex/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': thread },
      body: JSON.stringify({
        model: neon.slug, reasoning: { effort: 'low' }, input,
        tools: [{ type: 'function', name: 'echo', parameters: { type: 'object' } }],
      }),
      signal: AbortSignal.timeout(5000),
    });
    assert.ok(res.ok);
    return (await res.text()).split('\n').filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6))).at(-1);
  }

  for (const scenario of ['commentary-then-tool', 'commentary-then-tool-and-thought', 'answer-after-tool', 'context-then-tool',
    'read-denied-after-tool', 'read-denied-then-replay', 'read-denied-then-cancel',
    'read-denied-then-new-tool', 'read-denied-unrelated-failure']) {
    process.env.FAKE_AGY_SCENARIO = scenario;
    const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check the file.' }] }];
    const first = await turn(scenario, input);
    assert.equal(first.type, 'response.completed');
    assert.equal(first.response.end_turn, false);
    if (scenario === 'context-then-tool') assert.equal(first.response.usage.total_tokens, 21000);
    const items = first.response.output;
    assert.equal(items.find((item) => item.type === 'message')?.phase, 'commentary');
    const call = items.find((item) => item.type === 'function_call');
    assert.equal(call?.name, 'echo');
    const final = await turn(scenario, [
      ...input, ...items,
      { type: 'function_call_output', call_id: call.call_id, output: 'tool completed' },
    ]);
    if (scenario === 'read-denied-after-tool') {
      assert.equal(final.type, 'response.completed');
      assert.equal(final.response.output.filter((item) => item.type === 'function_call').length, 0);
      assert.equal(final.response.output.find((item) => item.phase === 'final_answer')?.content[0].text, 'Based on the completed result.');
      assert.equal(final.response.usage.total_tokens, 24000);
    } else if (scenario === 'read-denied-then-cancel') {
      assert.equal(final.type, 'response.failed');
      assert.match(final.response.error.message, /cancelled/);
    } else if (scenario === 'answer-after-tool' || scenario === 'context-then-tool') {
      assert.equal(final.type, 'response.completed');
      assert.equal(final.response.output.find((item) => item.phase === 'final_answer')?.content[0].text, 'I found the file.');
      if (scenario === 'context-then-tool') {
        assert.equal(final.response.usage.total_tokens, 25000, 'Aggregate work must not force the next turn to compact');
        assert.equal(state.contextWindow(neon.slug), 1048576);
        const { mergeCatalog } = await import('../src/catalog.js');
        assert.equal(mergeCatalog({ models: [neon] }, state, []).find((m) => m.slug === neon.slug).context_window, 1048576);
        process.env.FAKE_AGY_SCENARIO = 'context-usage';
        let history = [...input, ...final.response.output];
        for (let index = 0; index < 2; index++) {
          history.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] });
          const next = await turn(scenario, history);
          assert.equal(next.type, 'response.completed');
          assert.equal(next.response.usage.total_tokens, 11392);
          assert.ok(next.response.usage.total_tokens < state.contextWindow(neon.slug) * .9);
          history.push(...next.response.output);
        }
      }
    } else {
      assert.equal(final.type, 'response.failed');
      assert.match(final.response.error.message, /^Antigravity stopped\. Gemini stopped before giving a final reply/);
      const [, , sid, turnId] = items.find((item) => item.encrypted_content?.startsWith('ccb:v1:')).encrypted_content.split(':');
      assert.equal(state.isLatestTurn(sid, turnId), true, 'Keep the last delivered session marker');
    }
  }
});
