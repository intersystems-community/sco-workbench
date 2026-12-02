import { describe, it, expect } from 'vitest';
import {
  ensureRefreshTask,
  parseTaskJson,
  removeRefreshTask,
  requestContextRefresh,
} from '../../src/ai-assistant/context-refresh.js';
import {
  AI_SYSTEM_CLASSES,
  BATCH_CLASS,
  ENTITY_SEARCH_CLASS,
  GENERATE_CLASS,
  REFRESH_CLASS,
  REFRESH_LOG_CLASS,
  REFRESH_REQUEST_CLASS,
} from '../../src/process/system-classes-ai.js';
import { allSystemClasses } from '../../src/process/system-classes.js';
import type { NativeClient } from '../../src/iris/native-client.js';

function native(answer: (cls: string, method: string, args: unknown[]) => unknown): NativeClient & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    callValue: (cls: string, method: string, ...args: unknown[]) => {
      calls.push([cls, method, ...args]);
      return answer(cls, method, args);
    },
  } as unknown as NativeClient & { calls: unknown[][] };
}

const installed = (rest: (method: string, args: unknown[]) => unknown) =>
  native((cls, method, args) => (cls === '%Dictionary.CompiledClass' ? 1n : rest(method, args)));

describe('requestContextRefresh (best-effort, never throws)', () => {
  it.each(['started', 'queued', 'not-configured'] as const)('passes SCO\'s "%s" through', async (answer) => {
    const n = installed(() => answer);
    expect(await requestContextRefresh(n, 'sample-data', 'Test1: 12 rows added')).toEqual({ outcome: answer });
    expect(n.calls[1]).toEqual([REFRESH_CLASS, 'Request', 'sample-data', 'Test1: 12 rows added']);
  });

  it('system classes not installed → not-installed, and Request is never called', async () => {
    const n = native(() => 0n);
    expect((await requestContextRefresh(n, 'sample-data', 'x')).outcome).toBe('not-installed');
    expect(n.calls).toHaveLength(1);
  });

  it('SCO unreachable → error outcome, not an exception', async () => {
    const n = native(() => {
      throw new Error('SCO native connection unavailable');
    });
    expect(await requestContextRefresh(n, 'sample-data', 'x')).toEqual({ outcome: 'error', message: 'SCO native connection unavailable' });
  });

  it('an unexpected answer (e.g. "error" from SCO, or "1") → error', async () => {
    expect((await requestContextRefresh(installed(() => 'error'), 't', 'd')).outcome).toBe('error');
    expect((await requestContextRefresh(installed(() => 1n), 't', 'd')).outcome).toBe('error');
  });

  it('bounds the trigger and detail to the column sizes; a blank trigger becomes "unknown"', async () => {
    const n = installed(() => 'started');
    await requestContextRefresh(n, `  ${'t'.repeat(100)}  `, 'd'.repeat(5000));
    const [, , trigger, detail] = n.calls[1] as string[];
    expect(trigger).toHaveLength(64);
    expect(detail).toHaveLength(1000);
    await requestContextRefresh(n, '   ', '');
    expect((n.calls[3] as string[])[2]).toBe('unknown');
  });
});

describe('ensureRefreshTask / removeRefreshTask', () => {
  it('parses EnsureTask JSON', async () => {
    const n = installed(() => JSON.stringify({ ok: 1, taskId: 1007, created: 1, name: 'SC_WorkbenchAIContextRefresh', suspended: 0 }));
    expect(await ensureRefreshTask(n)).toEqual({ ok: true, taskId: '1007', created: true, name: 'SC_WorkbenchAIContextRefresh', suspended: false });
  });

  it('an SCO error comes back as ok:false, never thrown', async () => {
    expect(await ensureRefreshTask(installed(() => JSON.stringify({ ok: 0, error: 'ERROR #921: no privilege' })))).toEqual({
      ok: false,
      error: 'ERROR #921: no privilege',
    });
    expect((await ensureRefreshTask(native(() => 0n))).ok).toBe(false);
    expect(
      (
        await ensureRefreshTask(
          native(() => {
            throw new Error('down');
          }),
        )
      ).error,
    ).toBe('down');
    expect(parseTaskJson('<html>').ok).toBe(false);
  });

  it('removeRefreshTask: deleted, nothing to delete, error', async () => {
    expect(await removeRefreshTask(installed(() => JSON.stringify({ ok: 1, deleted: 1 })))).toEqual({ ok: true, deleted: true });
    expect(await removeRefreshTask(native(() => 0n))).toEqual({ ok: true, deleted: false });
    expect((await removeRefreshTask(installed(() => JSON.stringify({ ok: 0, error: 'locked' })))).ok).toBe(false);
  });
});

// ── the ObjectScript sources: rules verified live on SCO ────────────────

/** Remove "…" string literals (ObjectScript doubles quotes inside them) so braces and words in strings don't count. */
function stripStrings(src: string): string {
  return src.replace(/"(?:[^"]|"")*"/g, '""');
}

/** The bodies of every `try { … }` block (strings stripped). */
function tryBlocks(src: string): string[] {
  const s = stripStrings(src);
  const out: string[] = [];
  const re = /\btry\s*\{/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < s.length && depth > 0; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}') depth--;
    }
    out.push(s.slice(m.index + m[0].length, i - 1));
  }
  return out;
}

const objectScript = AI_SYSTEM_CLASSES.filter((c) => c.name !== ENTITY_SEARCH_CLASS);

describe('AI system classes', () => {
  it('are listed in compile order: Batch, request, log, ContextRefresh, EntitySearch, Generate', () => {
    expect(AI_SYSTEM_CLASSES.map((c) => c.name)).toEqual([
      BATCH_CLASS,
      REFRESH_REQUEST_CLASS,
      REFRESH_LOG_CLASS,
      REFRESH_CLASS,
      ENTITY_SEARCH_CLASS,
      GENERATE_CLASS,
    ]);
  });

  it('are compiled by the core after its own classes', () => {
    const names = allSystemClasses().map((c) => c.name);
    expect(names.slice(-AI_SYSTEM_CLASSES.length)).toEqual(AI_SYSTEM_CLASSES.map((c) => c.name));
  });

  it.each(AI_SYSTEM_CLASSES.map((c) => [c.name, c.source]))('%s: WBVERSION 1, the do-not-edit note, its own name', (name, source) => {
    expect(source).toContain('Parameter WBVERSION = 1;');
    expect(source).toContain('/// Installed by the SCO Workbench; do not edit.');
    expect(source).toMatch(new RegExp(`^Class ${name.replace(/\./g, '\\.')}\\b`, 'm'));
  });

  it.each(AI_SYSTEM_CLASSES.map((c) => [c.name, c.source]))('%s: no // comment between class members (breaks UDL)', (_n, source) => {
    expect(source.split('\n').filter((l) => /^\/\/(?!\/)/.test(l))).toEqual([]);
  });

  it.each(objectScript.map((c) => [c.name, c.source]))('%s: no space inside a postconditional', (_n, source) => {
    const bad = stripStrings(source)
      .split('\n')
      .filter((l) => /\b(?:quit|set|do|kill|lock|continue|hang|job):\S*\s(?:=|'=|<|>|'<|'>|\[|'\[|\]|&&|\|\|)\s/i.test(l));
    expect(bad).toEqual([]);
  });

  it.each(objectScript.map((c) => [c.name, c.source]))('%s: no QUIT with an argument inside TRY (RETURN instead)', (_n, source) => {
    for (const block of tryBlocks(source)) {
      expect(block).not.toMatch(/\bquit(?::\S+)?[ \t]+[^\s/}]/i);
    }
  });

  it.each(AI_SYSTEM_CLASSES.map((c) => [c.name, c.source]))('%s: no formal argument named output', (_n, source) => {
    expect(source).not.toMatch(/Method \w+\([^)]*\boutput\s+As\b/i);
  });

  it('the rule checks themselves catch the live failures they guard against', () => {
    const postconditional = /\b(?:quit|set|do|kill|lock|continue|hang|job):\S*\s(?:=|'=|<|>|'<|'>|\[|'\[|\]|&&|\|\|)\s/i;
    expect(postconditional.test(stripStrings('\tquit:x = "" 0'))).toBe(true);
    expect(postconditional.test(stripStrings('\tquit:x="" 0'))).toBe(false);
    expect(tryBlocks('try {\n set a = 1\n quit a\n} catch {\n}')[0]).toMatch(/\bquit(?::\S+)?[ \t]+[^\s/}]/i);
    expect(tryBlocks('try { set x = {"a": 1} } catch { }')[0]).toBe(' set x = {"": 1} ');
  });

  it('no property is an SQL reserved word', () => {
    const reserved = new Set(['TRIGGER', 'LAST', 'INPUT', 'USER', 'VALUE', 'ORDER', 'GROUP', 'KEY', 'LEVEL', 'SELECT', 'FROM']);
    for (const c of AI_SYSTEM_CLASSES) {
      for (const [, prop] of c.source.matchAll(/^Property (\w+) /gm)) expect(reserved.has(prop!.toUpperCase())).toBe(false);
    }
  });

  it('ContextRefresh: single job via a lock; the probe releases immediately; the watcher restarts a stranded request', () => {
    const src = AI_SYSTEM_CLASSES.find((c) => c.name === REFRESH_CLASS)!.source;
    expect(src).toContain('Extends %SYS.Task.Definition');
    expect(src).toContain('Parameter TaskName = "SCO Workbench AI context refresh";');
    expect(src).toContain('lock +^SC.Workbench.AI.Refresh:2');
    expect(src).toContain('lock -^SC.Workbench.AI.Refresh#"I"');
    // Request starts a job only when none is running (coalescing into one follow-up otherwise).
    expect(src).toMatch(/if \.\.IsRunning\(\) \{\s*set outcome = "queued"\s*\} else \{\s*job ##class\(SC\.Workbench\.AI\.ContextRefresh\)\.Run\(\)/);
    expect(src).toContain('runAIContextProcessingTasks');
    expect(src).toContain('_ProcessDDLTask');
    expect(src).toContain('_ReverseIndexTask');
    expect(src).toMatch(/Method OnTask\(\) As %Status/);
    expect(src).toContain('ClassMethod EnsureTask(');
  });

  it('nothing ever reads a credential key column', () => {
    for (const c of objectScript) expect(c.source).not.toMatch(/apiKey|apiEndpoint/i);
    // EntitySearch hands the decrypted key straight to the embedding client and never returns it.
    const es = AI_SYSTEM_CLASSES.find((c) => c.name === ENTITY_SEARCH_CLASS)!.source;
    expect(es).not.toMatch(/str\(e\)|repr\(e\)/);
    expect(es).not.toMatch(/SELECT[^"]*apiKey/i);
  });

  it('Generate: the job is stateless (empty history, throwaway session) and drops the spans', () => {
    const src = AI_SYSTEM_CLASSES.find((c) => c.name === GENERATE_CLASS)!.source;
    expect(src).toContain('"messages": []');
    expect(src).toContain('"wb-"_$system.Util.CreateGUID()');
    expect(src).toContain('env.%Get("response")');
    expect(src).not.toContain('AddSingleQAToSession');
    expect(src).toContain('$system.Process.Terminate(pid)');
  });
});
