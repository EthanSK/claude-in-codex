// Regressions for long-history decisions, evidence endings and model-switch/resume boundaries. — GPT-6.1 Sol
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retainHistory, estimateTokens } from '../src/contextBudget.js';
import { parseCodexRequest, buildClaudeUserMessage, makeMarker } from '../src/codexInput.js';

const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const assistant = (text) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

test('history larger than the old 60k characters retains early decisions and complete tool results when it fits', () => {
  const evidence = 'test output\n'.repeat(900) + 'VERDICT: failed; do not deploy';
  const input = [user('Approval: fix locally only; do not send email.'), assistant('earlier work\n'.repeat(10000)),
    { type: 'function_call_output', call_id: 'test-1', output: evidence }, user('Continue the local fix.')];
  const p = parseCodexRequest({ input }, undefined, undefined, { contextWindow: 1000000 });
  assert.ok(p.context.length > 60000);
  assert.match(p.context, /Approval: fix locally only; do not send email/);
  assert.ok(p.context.includes(evidence));
  assert.equal(p.contextStats.omittedItems, 0);
  assert.equal(p.promptText, 'Continue the local fix.');
});

test('oversized history favours original and later user decisions, preserves order, and declares omissions', () => {
  const entries = [
    { text: 'User: Initial approval: local only; no publish.', user: true },
    { text: 'Assistant: ' + 'bulk '.repeat(60000) },
    { text: 'User: Rejection: do not use the API billing route.', user: true },
    { text: 'Assistant: ' + 'more bulk '.repeat(60000) },
    { text: 'User: Final correction: preserve the existing draft.', user: true },
  ];
  const r = retainHistory(entries, { historyTokenBudget: 2000 });
  for (const word of ['Initial approval', 'Rejection:', 'Final correction']) assert.ok(r.text.includes(word));
  assert.ok(r.text.indexOf('Initial approval') < r.text.indexOf('Rejection:'));
  assert.ok(r.text.indexOf('Rejection:') < r.text.indexOf('Final correction'));
  assert.match(r.text, /Missing history is not permission/);
  assert.ok(r.stats.shortenedItems > 0 || r.stats.omittedItems > 0);
  assert.ok(estimateTokens(r.text) <= r.stats.budgetTokens);
});

test('large historical tool evidence keeps its call ID, beginning and final verdict', () => {
  const input = [user('Check this without rerunning a completed action.'),
    { type: 'function_call', name: 'test', call_id: 'evidence-77', arguments: '{"mode":"dry-run"}' },
    { type: 'function_call_output', call_id: 'evidence-77', output: 'BEGIN: existing deployment\n' + 'bulk\n'.repeat(50000) + '\nEND: test failed; deploy did not run' },
    user('What actually happened?')];
  const p = parseCodexRequest({ input }, undefined, undefined, { historyTokenBudget: 2000 });
  assert.match(p.context, /\[test call\] id=evidence-77/);
  assert.match(p.context, /\[tool output\] id=evidence-77 BEGIN: existing deployment/);
  assert.match(p.context, /END: test failed; deploy did not run/);
  assert.match(p.context, /middle of historical item omitted/);
});

test('forwarded tool schemas and current prompt reduce history without clipping the current request', () => {
  const p = parseCodexRequest({ instructions: 'system '.repeat(20000), tools: [{ name: 'large-tool', description: 'schema '.repeat(100000) }],
    input: [user('earlier decision'), assistant('acknowledged'), user('Current request stays whole.')] },
  undefined, undefined, { contextWindow: 100000 });
  assert.equal(p.contextStats.budgetTokens, 0);
  assert.equal(p.context, '');
  assert.equal(p.promptText, 'Current request stays whole.');
  assert.match(buildClaudeUserMessage(p, { newSession: true }).message.content[0].text, /Current request stays whole/);
  assert.match(buildClaudeUserMessage(p, { newSession: true }).message.content[0].text, /Earlier history could not fit/);
});

test('model-switch replay restores long earlier history while native resume sends only unseen items', () => {
  const marker = { type: 'reasoning', encrypted_content: makeMarker('native-session', 'turn-1') };
  const input = [user('Original permission: never overwrite the draft.'), assistant('work '.repeat(18000)), marker, user('Continue.')];
  const fresh = parseCodexRequest({ input }, () => false);
  assert.match(fresh.context, /Original permission: never overwrite the draft/);
  const resumed = parseCodexRequest({ input }, () => true);
  assert.equal(resumed.resume.sid, 'native-session');
  assert.equal(resumed.context, '');
  assert.equal(resumed.promptText, 'Continue.');
});

test('bounded multilingual excerpts preserve valid Unicode and account for image/reply overhead', () => {
  const r = retainHistory([{ text: 'User: ' + '承認😀'.repeat(5000) + ' end', user: true }], { historyTokenBudget: 500 });
  assert.ok(estimateTokens(r.text) <= 500);
  assert.doesNotMatch(r.text, /\uFFFD/);
  assert.match(r.text, /User:/);
  assert.match(r.text, / end$/);
  const images = retainHistory([{ text: 'some history' }], { contextWindow: 60000, imageCount: 8 });
  assert.equal(images.stats.budgetTokens, 0);
});

test('the configured token target and observed model window are separate constraints', () => {
  const entries = [{ text: 'history '.repeat(160000) }];
  const wide = retainHistory(entries, { contextWindow: 1000000 });
  assert.equal(wide.stats.budgetTokens, 100000);
  const narrow = retainHistory(entries, { contextWindow: 80000 });
  assert.ok(narrow.stats.budgetTokens < 100000);
  assert.ok(narrow.stats.estimatedTokens <= narrow.stats.budgetTokens);
  const off = retainHistory(entries, { historyTokenBudget: 0 });
  assert.equal(off.text, '');
});

test('raw first-party instructions not sent to Claude do not evict model-switch history', () => {
  const p = parseCodexRequest({ instructions: 'system '.repeat(200000), tools: [{ name:'shell', description:'Read a synthetic file' }],
    input: [user('Keep the earlier code: X-142.'), assistant('Saved the code.'), user('What is the code?')] },
    undefined, undefined, { contextWindow: 100000 });
  assert.match(p.context, /X-142/);
  assert.equal(p.contextStats.omittedItems, 0);
  assert.equal(p.promptText, 'What is the code?');
});
