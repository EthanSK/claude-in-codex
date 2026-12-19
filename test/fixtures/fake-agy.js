#!/usr/bin/env node
// Fake ACP provider for bridge tests, including observed and deliberately invalid permission envelopes. — GPT-6.1 Sol
import assert from 'node:assert/strict';
import readline from 'node:readline';
import fs from 'node:fs';
import net from 'node:net';

const sid = '8ec454da-f0d0-48bf-b487-429d0d2005fa';
const emit = (data) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...data })}\n`);
const reply = (id, result) => emit({ id, result });
const update = (sessionUpdate, text) => emit({
  method: 'session/update',
  params: { sessionId: sid, update: { sessionUpdate, content: { type: 'text', text } } },
});

assert.deepEqual(process.argv.slice(2), ['acp', '--include-default-customizations=false', '--sandbox']);
assert.equal(process.env.GEMINI_API_KEY, undefined);

let promptId;
let firstReasoningOnly = false;
let compactedNativeHistory = false;
let toolPromptAttempted = false;
const scenario = process.env.FAKE_AGY_SCENARIO;
const wrappedPermission = scenario?.startsWith('wrapped-');
const contextScenario = scenario?.startsWith('context-usage');
const usageFixture = contextScenario ? JSON.parse(fs.readFileSync(new URL('./antigravity-usage.json', import.meta.url), 'utf8')) : null;
const usageUpdate = (used, size = 1048576, sessionId = sid) => emit({
  method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used, size } },
});
const deniedRead = scenario?.startsWith('read-denied-');
const endsAfterTool = deniedRead || ['commentary-then-tool', 'commentary-then-tool-and-thought', 'answer-after-tool', 'context-then-tool'].includes(scenario);
let completing = false;
let toolSocket;
const permissions = new Map([
  [101, [sid, 'mcp_codex_echo', 'temporary']],
  [102, ['wrong-session', 'mcp_codex_echo', 'decline']],
  [103, [sid, 'native_command', 'decline']],
]);
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') reply(id, { protocolVersion: 1 });
  else if (method === 'session/new' && (scenario === 'compact' || scenario === 'simple-reply' || endsAfterTool)) {
    if (endsAfterTool) {
      toolSocket = params.mcpServers[0].env.find(({ name }) => name === 'CODEX_CLAUDE_BRIDGE_TOOLS_SOCKET').value;
    }
    reply(id, { sessionId: sid });
  }
  else if (method === 'session/load') {
    assert.equal(params.sessionId, sid);
    if (contextScenario) usageUpdate(900000);
    update('agent_message_chunk', 'Old replayed history');
    reply(id, {});
  } else if (method === 'session/set_config_option') {
    const settings = { model: 'gemini-4-neon', thought_level: 'low', mode: 'plan' };
    assert.equal(params.value, settings[params.configId]);
    reply(id, { configOptions: [{ id: params.configId, currentValue: params.value }] });
  } else if (method === 'session/prompt') {
    if (contextScenario) {
      if (params.prompt[0].text === '/compact') {
        usageUpdate(900000);
        reply(id, { stopReason: 'end_turn' });
        continue;
      }
      const phase = scenario === 'context-usage-resume' ? 'followup' : 'tools';
      for (const item of usageFixture.filter((item) => item.phase === phase && item.update)) {
        emit({ method: 'session/update', params: { sessionId: sid, update: item.update } });
      }
      if (scenario === 'context-usage-invalid') {
        usageUpdate(null); usageUpdate(-1); usageUpdate(1, null); usageUpdate(999999, 1048576, 'wrong-session');
      }
      if (scenario === 'context-usage-overflow') usageUpdate(1048577);
      if (scenario === 'context-usage-compact') usageUpdate(3000);
      update('agent_message_chunk', 'Current context verified');
      reply(id, usageFixture.find((item) => item.phase === phase && item.result).result);
      continue;
    }
    if (wrappedPermission) {
      assert.equal(toolPromptAttempted, false, 'Do not replay an approved tool or an untracked call');
      toolPromptAttempted = true;
      promptId = id;
      const permission = JSON.parse(fs.readFileSync(new URL('./antigravity-mcp-permission.json', import.meta.url), 'utf8'));
      if (scenario === 'wrapped-foreign-server') permission.params.toolCall.rawInput.ServerName = 'foreign';
      if (scenario === 'wrapped-unoffered-tool') permission.params.toolCall.rawInput.ToolName = 'unoffered';
      if (scenario === 'wrapped-native-tool') permission.params.toolCall.name = 'run_command';
      if (scenario === 'wrapped-wrong-session') permission.params.sessionId = 'wrong-session';
      if (scenario === 'wrapped-missing-identity') delete permission.params.toolCall.rawInput;
      if (scenario === 'wrapped-conflicting-identity') permission.params.toolCall.args.ServerName = 'foreign';
      emit(permission);
      continue;
    }
    if (scenario === 'simple-reply') {
      update('agent_message_chunk', 'Gemini is ready.');
      reply(id, { stopReason: 'end_turn' });
      continue;
    }
    if (endsAfterTool) {
      if (deniedRead && toolPromptAttempted) {
        assert.equal(completing, false, 'Only one continuation');
        completing = true;
        assert.equal(params.sessionId, sid);
        assert.equal(params.prompt.length, 1);
        assert.match(params.prompt[0].text, /without calling tools/i);
        assert.doesNotMatch(params.prompt[0].text, /Check the file/);
        if (scenario === 'read-denied-then-replay') {
          promptId = id;
          emit({ id: 303, method: 'session/request_permission', params: {
            sessionId: sid, toolCall: { name: 'mcp_codex_echo', toolCallId: 'repeat' },
            options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
          } });
        } else {
          usageUpdate(24000);
          update('agent_message_chunk', 'Based on the completed result.');
          reply(id, { stopReason: 'end_turn' });
        }
        continue;
      }
      assert.equal(toolPromptAttempted, false, 'Never replay a prompt after a tool ran');
      toolPromptAttempted = true;
      if (scenario === 'context-then-tool') usageUpdate(21000);
      update('agent_message_chunk', 'I’ll check the file.');
      emit({
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'fixture-read', status: 'pending' } },
      });
      const socket = net.createConnection(toolSocket);
      socket.write(JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } }) + '\n');
      const responses = readline.createInterface({ input: socket });
      try {
        const result = await responses[Symbol.asyncIterator]().next();
        assert.match(result.value, /tool completed/);
      } finally {
        responses.close();
        socket.destroy();
      }
      if (deniedRead) {
        promptId = id;
        const permission = JSON.parse(fs.readFileSync(new URL('./antigravity-read-permission.json', import.meta.url), 'utf8'));
        const call = permission.params.toolCall;
        emit({ method: 'session/update', params: { sessionId: sid, update: { ...call, status: 'in_progress' } } });
        emit({ method: 'session/update', params: { sessionId: sid, update: { ...call, sessionUpdate: 'tool_call_update' } } });
        emit(permission);
        continue;
      }
      if (scenario === 'context-then-tool') usageUpdate(25000);
      if (scenario === 'answer-after-tool' || scenario === 'context-then-tool') update('agent_message_chunk', 'I found the file.');
      else if (scenario === 'commentary-then-tool-and-thought') update('agent_thought_chunk', 'Only internal reasoning followed the work.');
      reply(id, { stopReason: 'end_turn', ...(scenario === 'context-then-tool' ? { usage: { inputTokens: 2000000, cachedReadTokens: 1900000, outputTokens: 5000, thoughtTokens: 1000 } } : {}) });
      continue;
    }
    if (scenario === 'denied-tool' || scenario === 'approved-tool') {
      if (!toolPromptAttempted) {
        toolPromptAttempted = true;
        promptId = id;
        const name = scenario === 'denied-tool' ? 'native_command' : 'mcp_codex_echo';
        const toolCallId = 'permission-probe';
        emit({
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId, status: 'pending' } },
        });
        emit({
          id: 201, method: 'session/request_permission',
          params: { sessionId: sid, toolCall: { name, toolCallId }, options: [
            { kind: 'allow_once', optionId: 'temporary' },
            { kind: 'reject_once', optionId: 'decline' },
          ] },
        });
      } else {
        assert.equal(scenario, 'denied-tool', 'Never replay a prompt after an approved action');
        assert.match(params.prompt[0].text, /tool request was declined/);
        assert.match(params.prompt[0].text, /tools provided by Codex/);
        update('agent_message_chunk', 'Recovered after a denied tool');
        reply(id, { stopReason: 'end_turn' });
      }
      continue;
    }
    if (scenario === 'compact') {
      if (params.prompt[0].text === '/compact') {
        compactedNativeHistory = true;
      } else {
        assert.match(params.prompt[0].text, /prepare context for the next turn/);
        if (compactedNativeHistory) {
          assert.match(params.prompt.at(-1).text, /finished-tool-token-179/);
          fs.writeFileSync('tool-output-received', 'finished-tool-token-179');
        } else {
          assert.match(params.prompt[1].text, /checkpoint-token-389/);
        }
        update('agent_message_chunk', 'Checkpoint must stay inside Antigravity');
      }
      reply(id, { stopReason: 'end_turn' });
      continue;
    }
    if (scenario === 'reasoning-only') {
      if (!firstReasoningOnly) {
        firstReasoningOnly = true;
        update('agent_thought_chunk', 'First turn ended without an answer');
        reply(id, { stopReason: 'max_tokens', usage: { inputTokens: 10, outputTokens: 3 } });
      } else {
        assert.match(params.prompt[0].text, /Finish answering the previous user request/);
        update('agent_message_chunk', 'Visible continuation');
        reply(id, { stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1 } });
      }
      continue;
    }
    assert.equal(params.prompt[0].type, 'text');
    assert.match(params.prompt[0].text, /^system notes\n.*native read_file/);
    assert.deepEqual(params.prompt.slice(1), [
      { type: 'image', mimeType: 'image/png', data: 'image-data' },
    ]);
    promptId = id;
    for (const [id, [sessionId, name]] of permissions) {
      emit({
        id, method: 'session/request_permission',
        params: {
          sessionId, toolCall: { name }, options: [
            { kind: 'allow_always', optionId: 'persistent' },
            { kind: 'allow_once', optionId: 'temporary' },
            { kind: 'reject_once', optionId: 'decline' },
          ],
        },
      });
    }
  } else if (deniedRead && id === '302') {
    assert.equal(result.outcome.optionId, 'deny');
    for (const status of ['in_progress', 'failed']) {
      emit({ method: 'session/update', params: { sessionId: sid, update: {
        sessionUpdate: 'tool_call_update', name: 'read_file', status,
        toolCallId: scenario === 'read-denied-unrelated-failure' ? 'another-call' : 'read-attempt',
      } } });
    }
    if (scenario === 'read-denied-then-new-tool') {
      emit({ method: 'session/update', params: { sessionId: sid, update: {
        sessionUpdate: 'tool_call', toolCallId: 'later-call', status: 'pending',
      } } });
    }
    reply(promptId, { stopReason: scenario === 'read-denied-then-cancel' ? 'cancelled' : 'end_turn' });
  } else if (deniedRead && id === 303) {
    assert.equal(result.outcome.optionId, 'no');
    reply(promptId, { stopReason: 'end_turn' });
  } else if (wrappedPermission && id === 101) {
    const allowed = scenario === 'wrapped-offered-tool';
    assert.equal(result.outcome.optionId, allowed ? 'allow' : 'deny');
    update('agent_message_chunk', allowed ? 'Wrapped Codex tool approved once' : 'Unsupported tool declined');
    reply(promptId, { stopReason: 'end_turn' });
  } else if (id === 201) {
    assert.equal(result.outcome.optionId, scenario === 'denied-tool' ? 'decline' : 'temporary');
    reply(promptId, { stopReason: 'end_turn' });
  } else {
    assert.equal(result.outcome.optionId, permissions.get(id)[2]);
    permissions.delete(id);
    if (!permissions.size) {
      update('agent_thought_chunk', 'Thinking');
      update('agent_message_chunk', 'Verified');
      reply(promptId, { stopReason: 'end_turn', usage: { inputTokens: 7, cachedReadTokens: 13, outputTokens: 7, thoughtTokens: 5 } });
    }
  }
}
