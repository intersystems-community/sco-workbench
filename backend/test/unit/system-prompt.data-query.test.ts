import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSystemPrompt } from '../../src/agent/system-prompt.js';
import { CONTEXT_LOOKUP_TOOLS, STATE_CHANGING_TOOLS } from '../../src/tools/index.js';
import type { Env } from '../../src/config/env.js';

const env = { IRIS_NAMESPACE: 'SC', ANTHROPIC_MODEL: 'm', IRIS_WEB_PORT: 52773, IRIS_SUPERSERVER_PORT: 1972 } as unknown as Env;
const skill = readFileSync(fileURLToPath(new URL('../../.claude/skills/data-query/SKILL.md', import.meta.url)), 'utf8');

describe('the data-query skill', () => {
  it.each(['agent', 'guided'] as const)('the %s prompt routes data questions to it', (mode) => {
    const p = buildSystemPrompt(env, mode);
    expect(p).toContain('**data-query** skill');
    expect(p).toMatch(/how many/);
  });

  it('its tool is a read-only lookup, usable in Guided mode, never gated as state-changing', () => {
    expect(CONTEXT_LOOKUP_TOOLS.has('sco_ask_data_question')).toBe(true);
    expect(STATE_CHANGING_TOOLS.has('sco_ask_data_question')).toBe(false);
  });

  it('checks readiness first and warns when the Azure OpenAI credentials are missing', () => {
    expect(skill).toMatch(/^name: data-query$/m);
    const first = skill.indexOf('sco_ai_assistant_status');
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(skill.indexOf('sco_ask_data_question {question'));
    expect(skill).toContain("The SCO AI Assistant isn't configured yet: its Azure OpenAI credentials have not");
    expect(skill).toContain('Do **not** call `sco_ask_data_question`');
    // The warning the user sees names the product, never the platform.
    const warning = skill.slice(skill.indexOf('> ⚠'), skill.indexOf('upload them first.'));
    expect(warning).toContain('Supply Chain Orchestrator');
    expect(warning).not.toMatch(/\bIRIS\b/);
  });
});
