Observed on 8 December 2026 with Antigravity ACP Server 1.5.26 through the existing Google subscription. A disposable session called an echo fixture three times, then answered a tool-free follow-up. The fixture retains only usage notifications and prompt-result counters; no prompts, account identifiers or credentials.

The tools prompt reported 56,207 aggregate work tokens but only 11,392 tokens currently in context. The follow-up reported 11,488 currently used. Both advertised a 1,048,576-token context window. thoughtTokens is a subset of outputTokens: totalTokens equals inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens, without adding thoughtTokens again.

usage_update.used/size describe the current session context; session/prompt usage counts work across the prompt's model calls. Keep those separate. The overflow, invalid-notification and compaction-reset variants in fake-agy.js are synthetic boundary cases based on this observed shape.
