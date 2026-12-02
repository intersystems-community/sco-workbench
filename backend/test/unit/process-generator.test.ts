import { describe, it, expect } from 'vitest';
import { generateProcessClass, processClassNames } from '../../src/process/process-generator.js';
import { buildSpec, renderSpecJson, stringifySpec } from '../../src/process/spec-renderer.js';
import { renderCondition } from '../../src/process/predicate-renderer.js';
import { parseEdgeLabel } from '../../src/process/edge-labels.js';
import { CONTEXT_MEMBERS } from '../../src/process/context-members.js';
import { ISSUE_CONTEXT_CLASS, CORE_SYSTEM_CLASSES } from '../../src/process/system-classes.js';
import { earlyArrivalDefinition, earlyArrivalLogic, extendedDefinition, extendedLogic } from '../fixtures/early-arrival.js';

function bplOf(source: string): string {
  return source.slice(source.indexOf('<process'), source.indexOf('</process>') + 10);
}

describe('processClassNames', () => {
  it('derives stable names from the case id and the item name', () => {
    expect(processClassNames('1', 'EarlyArrivalBP')).toEqual({
      className: 'SC.Workbench.Process1.BP.EarlyArrivalBPProcess',
      candidateClassName: 'SC.Workbench.Process1.Candidate.EarlyArrivalBPProcess',
      packageName: 'SC.Workbench.Process1',
    });
    expect(processClassNames('12', 'early arrival - v2').className).toBe('SC.Workbench.Process12.BP.earlyarrivalv2Process');
    expect(processClassNames('3', '2nd try').className).toBe('SC.Workbench.Process3.BP.P2ndtryProcess');
    expect(() => processClassNames('../x', 'A')).toThrow();
  });
});

describe('generateProcessClass — EarlyArrivalBP', () => {
  const g = generateProcessClass(earlyArrivalDefinition(), earlyArrivalLogic(), 3, 1);

  it('is byte-stable', () => {
    const again = generateProcessClass(earlyArrivalDefinition(), earlyArrivalLogic(), 3, 1);
    expect(again.bplSource).toBe(g.bplSource);
    expect(g.bplSource).toMatchSnapshot();
  });

  it('uses only the allowed BPL elements and never sends anything', () => {
    const tags = [...bplOf(g.bplSource).matchAll(/<([a-z]+)[\s>]/g)].map((m) => m[1]);
    const allowed = new Set(['process', 'context', 'property', 'parameters', 'parameter', 'sequence', 'scope', 'code', 'switch', 'case', 'default', 'faulthandlers', 'catchall']);
    expect(tags.filter((t) => !allowed.has(t!))).toEqual([]);
    for (const banned of ['<call', '<sql', '<alert', '<transform', '<sync', 'SendRequest', 'context.issueId', '%Save', 'SC.Core.AI']) {
      expect(g.bplSource).not.toContain(banned);
    }
  });

  it('system steps appear exactly once each, through the context class', () => {
    const count = (s: string) => g.bplSource.split(s).length - 1;
    expect(count('do context.Load(request, $classname(process))')).toBe(1);
    expect(count('do context.Finalise()')).toBe(1);
    expect(count('do context.Fail()')).toBe(1);
    expect(g.bplSource).toContain(`contextsuperclass='${ISSUE_CONTEXT_CLASS}'`);
    expect(g.bplSource).toContain(`DependsOn = ${ISSUE_CONTEXT_CLASS}`);
    expect(g.bplSource).not.toMatch(/^Storage /m);
  });

  it('every decision is one QueryNode call and starts with an Undetermined case', () => {
    expect(g.bplSource.match(/context\.QueryNode\(/g)).toHaveLength(2);
    const bpl = bplOf(g.bplSource);
    for (const v of ['moreShipmentsToday', 'shipmentValue']) {
      const sw = bpl.indexOf(`context.${v} = context.QueryNode`);
      const firstCase = bpl.indexOf('<case', sw);
      expect(bpl.slice(firstCase, firstCase + 80)).toContain(`condition='(context.${v} = "")'`);
    }
  });

  it('the decisions are nested: n3 runs only on n2’s Yes branch', () => {
    const bpl = bplOf(g.bplSource);
    const yes = bpl.indexOf("<case name='Yes'");
    const n3 = bpl.indexOf('QueryNode("n3")');
    const no = bpl.indexOf("<default name='No'>");
    expect(yes).toBeGreaterThan(0);
    expect(n3).toBeGreaterThan(yes);
    expect(no).toBeGreaterThan(n3);
  });

  it('a full-coverage numeric switch gets no default; a gap gets NoRuleMatched', () => {
    expect(g.bplSource).not.toContain('NoRuleMatched');
    const def = earlyArrivalDefinition();
    const gap = { ...def, edges: def.edges.map((e) => (e.id === 'e5' ? { ...e, label: '1001-5000' } : e)) };
    expect(generateProcessClass(gap, earlyArrivalLogic(), 1, 1).bplSource).toContain('do context.NoRuleMatched("n3")');
  });

  it('declares one context property per result variable', () => {
    expect(g.bplSource).toContain("<property name='moreShipmentsToday' type='%String' instantiate='0'>");
    expect(g.bplSource).toContain("<property name='shipmentValue' type='%String' instantiate='0'>");
  });
});

describe('XML and spec escaping', () => {
  it('user text with quotes, ampersands and angle brackets stays in attributes, never in CDATA', () => {
    const def = earlyArrivalDefinition();
    const nasty = { ...def, nodes: def.nodes.map((n) => (n.id === 'n5' ? { ...n, text: `Refuse & say "no" <now> it's ]]> done` } : n)) };
    const g = generateProcessClass(nasty, earlyArrivalLogic(), 1, 1);
    expect(g.bplSource).toContain("name='n5 · Refuse &amp; say \"no\" &lt;now&gt; it&apos;s ]]&gt; done'");
    for (const cdata of g.bplSource.match(/<!\[CDATA\[.*?\]\]>/g) ?? []) expect(cdata).not.toContain('Refuse');
  });

  it('the spec escapes braces and non-ASCII so the UDL XData block stays balanced', () => {
    const s = stringifySpec({ a: 'x { y } – ü 😀', b: [1, 2], c: { d: null } });
    expect(s).not.toMatch(/[{}](?=[^"]*"[^"]*$)/m);
    expect(s).toContain('"x \\u007b y \\u007d \\u2013 \\u00fc \\ud83d\\ude00"');
    expect(JSON.parse(s)).toEqual({ a: 'x { y } – ü 😀', b: [1, 2], c: { d: null } });
  });

  it('the spec stores rendered SQL with one parameter source per ?', () => {
    const spec = buildSpec(extendedDefinition(), extendedLogic(), 4, 1);
    for (const node of Object.values(spec.nodes)) {
      if (node.kind === 'leaf' || node.kind === 'workflow') continue;
      const queries = [node.query, ...(node.clauses ?? []).map((c) => c.query), ...(node.outputs ?? []), node.evidence].filter(Boolean);
      for (const q of queries) expect(q!.sql.split('?').length - 1).toBe(q!.params.length);
    }
    const n2 = spec.nodes.n2!;
    if (n2.kind === 'leaf' || n2.kind === 'workflow') throw new Error('n2');
    expect(n2.query!.params).toEqual([{ from: 'run', field: 'now' }, { from: 'impacted', field: 'uid' }]);
    const n8 = spec.nodes.n8!;
    if (n8.kind === 'leaf' || n8.kind === 'workflow') throw new Error('n8');
    expect(n8.query!.params).toEqual([{ from: 'output', nodeId: 'n2', name: 'earliestOtherShipmentUid' }]);
    const n11 = spec.nodes.n11!;
    if (n11.kind === 'leaf' || n11.kind === 'workflow') throw new Error('n11');
    expect(n11.combine).toEqual({ op: 'and', args: [1, 2] });
    expect(n11.clauses![0]!.query.params.map((p) => p.from)).toEqual(['impacted', 'run', 'run']);
    expect(JSON.parse(renderSpecJson(spec))).toEqual(JSON.parse(JSON.stringify(spec)));
  });

  it('refuses to build without confirmed logic for every decision', () => {
    const { n3: _n3, ...rest } = earlyArrivalLogic();
    expect(() => buildSpec(earlyArrivalDefinition(), rest, 1, 1)).toThrow(/n3 has no confirmed logic/);
  });
});

describe('predicate rendering (left-to-right precedence, constants quoted)', () => {
  const c = (label: string, kind: 'if' | 'switch' = 'switch') => {
    const p = parseEdgeLabel(label, kind);
    if (!p.ok) throw new Error(p.error);
    return renderCondition(p.pred, 'v');
  };
  it.each([
    ['<1000', '(+context.v < 1000)'],
    ['1000-5000', '((+context.v >= 1000) && (+context.v <= 5000))'],
    ['>-3', '(+context.v > (-3))'],
    ['!=5', "(+context.v '= 5)"],
    ['in 1, 2', '((+context.v = 1) || (+context.v = 2))'],
    ['Late', '($ZCONVERT(context.v,"U") = "LATE")'],
    ['not On "time"', '($ZCONVERT(context.v,"U") \'= "ON ""TIME""")'],
    ['Late, Delayed', '(($ZCONVERT(context.v,"U") = "LATE") || ($ZCONVERT(context.v,"U") = "DELAYED"))'],
  ])('%j → %s', (label, cond) => expect(c(label)).toBe(cond));

  it('the fallback branch renders as <default>', () => expect(renderCondition({ kind: 'default' }, 'v')).toBeNull());

  it('If branches', () => {
    expect(c('yes', 'if')).toBe('(context.v = "yes")');
    expect(c('no', 'if')).toBeNull();
  });
});

describe('context members lockstep', () => {
  it('every property and method of the context class is a reserved variable name', () => {
    const src = CORE_SYSTEM_CLASSES.find((x) => x.name === ISSUE_CONTEXT_CLASS)!.source;
    const members = [...src.matchAll(/^(?:Property|Method|ClassMethod) (\w+)/gm)].map((m) => m[1]!.toLowerCase());
    const reserved = new Set(CONTEXT_MEMBERS.map((m) => m.toLowerCase()));
    expect(members.filter((m) => !reserved.has(m))).toEqual([]);
  });
});

describe('optional system class versions', () => {
  it('each optional class declares its own WBVERSION, and states compare it with SCO', async () => {
    const { AI_SYSTEM_CLASSES } = await import('../../src/process/system-classes-ai.js');
    const { sourceVersion, optionalSystemClassStates } = await import('../../src/process/system-classes.js');
    for (const c of AI_SYSTEM_CLASSES) expect(sourceVersion(c.source), c.name).toBeGreaterThan(0);
    const [first, second, third] = AI_SYSTEM_CLASSES;
    const q = {
      query: async <R>(sql: string) =>
        (/CompiledClass/.test(sql)
          ? [{ Name: first!.name }, { Name: second!.name }, { Name: third!.name }]
          : [
              { parent: first!.name, v: sourceVersion(first!.source) },
              { parent: second!.name, v: sourceVersion(second!.source) - 1 },
              { parent: third!.name, v: sourceVersion(third!.source) + 1 },
            ]) as R[],
    };
    const states = await optionalSystemClassStates(q);
    expect(states.slice(0, 4).map((x) => x.state)).toEqual(['current', 'outdated', 'newer', 'missing']);
  });
});
