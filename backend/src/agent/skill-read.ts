import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

/**
 * The built-in `Read` tool, limited to the skill files.
 *
 * Why Read at all: the SDK's `Skill` tool loads a skill's SKILL.md body and nothing
 * else. Each SKILL.md then routes to its `references/*.md` ("read
 * references/agent-workflow.md and follow it") — progressive disclosure, and the SDK
 * expects the model to open those with `Read`. Without it the agent works from the
 * SKILL.md summary alone and says "the skill file cannot be loaded from here".
 *
 * Why limited: the agent's cwd is the backend root, which holds `.env` with the
 * provider and SCO credentials, and Read inside the cwd can be auto-approved without
 * `canUseTool` being asked. A PreToolUse hook runs on every call regardless of the
 * permission path, so the hook is the bound; `canUseTool` repeats the check.
 */
export const SKILLS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude', 'skills');

const READ_TOOL = 'Read';

/** Is this an absolute path to an existing .md file inside the skills folder (symlinks resolved)? */
export function isSkillFile(path: unknown, root: string = SKILLS_ROOT): boolean {
  if (typeof path !== 'string' || !isAbsolute(path) || !path.toLowerCase().endsWith('.md')) return false;
  try {
    const real = realpathSync(path);
    const base = realpathSync(root);
    return real.startsWith(base + sep) && real.toLowerCase().endsWith('.md') && statSync(real).isFile();
  } catch {
    return false;
  }
}

/** The message a refused Read returns to the model. */
export const SKILL_READ_DENIED = `Read is limited to the skill files under ${SKILLS_ROOT} (SKILL.md and its references/*.md, by absolute path).`;

/** The file a Read call asks for. */
export function readTarget(input: unknown): unknown {
  return input && typeof input === 'object' ? (input as { file_path?: unknown }).file_path : undefined;
}

/** PreToolUse: allow Read on a skill file, deny it anywhere else; other tools are not this hook's business. */
export const skillReadHook: HookCallback = async (input) => {
  if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== READ_TOOL) return {};
  const allowed = isSkillFile(readTarget(input.tool_input));
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: allowed ? 'allow' : 'deny',
      ...(allowed ? {} : { permissionDecisionReason: SKILL_READ_DENIED }),
    },
  };
};
