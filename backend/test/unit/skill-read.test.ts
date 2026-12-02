import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SKILLS_ROOT, isSkillFile, skillReadHook } from '../../src/agent/skill-read.js';
import { buildOptions, makeCanUseTool } from '../../src/agent/agent.js';

const signal = new AbortController().signal;
const preRead = (file_path: unknown) => ({
  hook_event_name: 'PreToolUse' as const,
  session_id: 's',
  transcript_path: '',
  cwd: '',
  tool_name: 'Read',
  tool_input: { file_path },
  tool_use_id: 't',
});
const decisionOf = async (file_path: unknown) => {
  const out = (await skillReadHook(preRead(file_path) as never, 't', { signal })) as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };
  return out.hookSpecificOutput?.permissionDecision;
};

describe('isSkillFile', () => {
  it('accepts the reference files each skill routes to', () => {
    for (const f of [
      'business-process/SKILL.md',
      'business-process/references/agent-workflow.md',
      'business-process/references/guided-workflow.md',
      'business-process/references/node-logic.md',
      'cube/references/agent-workflow.md',
      'data-integration/references/dtl.md',
      'data-model/references/object-definition.md',
      'kpi/references/kpi-definition.md',
    ]) {
      expect(isSkillFile(join(SKILLS_ROOT, f)), f).toBe(true);
    }
  });

  it('refuses anything outside the skills folder, including a path that climbs out of it', () => {
    for (const f of [
      join(SKILLS_ROOT, '..', '..', '.env'),
      join(SKILLS_ROOT, 'business-process', '..', '..', '..', 'package.json'),
      join(SKILLS_ROOT, '..', 'settings.json'),
      '/etc/passwd',
      `${SKILLS_ROOT}-evil/x.md`,
    ]) {
      expect(isSkillFile(f), f).toBe(false);
    }
  });

  it('refuses a non-markdown file, a missing file, a relative path and a non-string', () => {
    expect(isSkillFile(join(SKILLS_ROOT, 'business-process'))).toBe(false);
    expect(isSkillFile(join(SKILLS_ROOT, 'business-process', 'references', 'nope.md'))).toBe(false);
    expect(isSkillFile('business-process/SKILL.md')).toBe(false);
    expect(isSkillFile(undefined)).toBe(false);
    expect(isSkillFile(42)).toBe(false);
  });

  it('refuses a symlink inside the skills folder that points outside it', () => {
    const outside = mkdtempSync(join(tmpdir(), 'skill-read-'));
    const secret = join(outside, 'secret.md');
    writeFileSync(secret, 'secret');
    const root = mkdtempSync(join(tmpdir(), 'skills-root-'));
    mkdirSync(join(root, 'x'));
    symlinkSync(secret, join(root, 'x', 'link.md'));
    expect(isSkillFile(join(root, 'x', 'link.md'), root)).toBe(false);
    writeFileSync(join(root, 'x', 'real.md'), 'ok');
    expect(isSkillFile(join(root, 'x', 'real.md'), root)).toBe(true);
  });
});

describe('skillReadHook', () => {
  it('lets Read open a skill reference file', async () => {
    expect(await decisionOf(join(SKILLS_ROOT, 'business-process', 'references', 'agent-workflow.md'))).toBe('allow');
  });

  it('denies Read anywhere else, with a reason the model can act on', async () => {
    const out = (await skillReadHook(preRead(join(SKILLS_ROOT, '..', '..', '.env')) as never, 't', { signal })) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toMatch(/skill/i);
    expect(await decisionOf('/etc/passwd')).toBe('deny');
    expect(await decisionOf(undefined)).toBe('deny');
  });

  it('leaves other tools to the permission layer', async () => {
    const out = await skillReadHook({ ...preRead('x'), tool_name: 'mcp__sco__sco_get_process' } as never, 't', { signal });
    expect(out).toEqual({});
  });
});

describe('Read in the agent options', () => {
  it('is offered, and every Read call goes through the hook', () => {
    const opts = buildOptions({ env: {} as never, iris: {} as never, broker: {} as never, questions: {} as never, ui: {} as never });
    expect(opts.tools).toContain('Read');
    const matchers = opts.hooks?.PreToolUse ?? [];
    expect(matchers.some((m) => m.matcher === 'Read' && m.hooks.includes(skillReadHook))).toBe(true);
  });

  it('canUseTool allows a skill file and denies any other path, in both modes', async () => {
    for (const mode of ['agent', 'guided'] as const) {
      const can = makeCanUseTool(mode);
      const ok = await can('Read', { file_path: join(SKILLS_ROOT, 'kpi', 'SKILL.md') });
      expect(ok.behavior, mode).toBe('allow');
      const no = await can('Read', { file_path: join(SKILLS_ROOT, '..', '..', '.env') });
      expect(no.behavior, mode).toBe('deny');
    }
  });
});

describe('system prompt', () => {
  it('tells the model, in both modes, to open the skill reference files with Read', async () => {
    const { buildSystemPrompt } = await import('../../src/agent/system-prompt.js');
    for (const mode of ['agent', 'guided'] as const) {
      expect(buildSystemPrompt({} as never, mode), mode).toMatch(/references\/\*\.md\) — open each one with the Read tool/);
    }
  });
});
