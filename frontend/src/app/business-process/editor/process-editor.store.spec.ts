import { TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import { CONFLICT_MESSAGE, ProcessEditorStore, VALIDATE_DEBOUNCE_MS, sameDefinition, toInput } from './process-editor.store';
import { DeployFlow, PLAN_CHANGED_NOTICE } from './deploy-flow';
import { ProcessService } from '../../services/process.service';
import { okValidation, sampleCase, sampleDefinition, samplePlan } from '../testing';
import type { ProcessCase } from '../../services/process.models';
import { changeKind, setNodeText } from '../tree-ops';

const httpError = (status: number, body: Record<string, unknown>) => ({ status, error: body });

function setup(pc: ProcessCase = sampleCase()) {
  const api = {
    get: vi.fn(() => of({ process: pc })),
    create: vi.fn(() => of({ process: pc })),
    update: vi.fn(() => of({ process: pc })),
    validate: vi.fn(() => of({ validation: okValidation() })),
    plan: vi.fn(() => of({ plan: samplePlan() })),
    deploy: vi.fn(() => of({ ok: true, caseId: '7', mode: 'update' as const, rev: 4, state: 'deployed' as const, steps: [] })),
    confirm: vi.fn(() => of({ process: pc })),
  };
  TestBed.configureTestingModule({
    providers: [ProcessEditorStore, DeployFlow, { provide: ProcessService, useValue: api }],
  });
  return { store: TestBed.inject(ProcessEditorStore), flow: TestBed.inject(DeployFlow), api };
}

describe('ProcessEditorStore', () => {
  afterEach(() => {
    vi.useRealTimers();
    TestBed.resetTestingModule();
  });

  it('starts a new process clean (not dirty) with Start selected', () => {
    const { store } = setup();
    store.startNew();
    expect(store.isNew()).toBe(true);
    expect(store.dirty()).toBe(false);
    expect(store.selection()).toEqual({ kind: 'node', id: 'n1' });
  });

  it('creates a new process without sending an updatedAt', async () => {
    const { store, api } = setup();
    store.startNew();
    store.patchSettings({ itemName: 'EarlyArrivalBP' });
    expect(await store.save()).toBe(true);
    const [body] = api.create.mock.calls[0] as unknown as [Record<string, unknown>];
    expect('updatedAt' in body).toBe(false);
    expect(store.caseId()).toBe('7');
    expect(store.dirty()).toBe(false);
  });

  it('sends the updatedAt it last saw on update (optimistic concurrency)', async () => {
    const { store, api } = setup();
    await store.load('7');
    store.edit((d) => setNodeText(d, 'n5', 'Refuse it'));
    await store.save();
    const [id, body] = api.update.mock.calls[0] as unknown as [string, { updatedAt: string }];
    expect(id).toBe('7');
    expect(body.updatedAt).toBe('2026-10-14T10:00:00.000Z');
  });

  it('a name that is already taken is an ordinary error, not a reload prompt', async () => {
    const { store, api } = setup();
    store.patchSettings({ itemName: 'EarlyArrivalBP' });
    api.create.mockReturnValue(throwError(() => httpError(409, { error: 'Another business process is already named "EarlyArrivalBP".', code: 'CONFLICT' })) as never);
    expect(await store.save()).toBe(false);
    expect(store.conflict()).toBe(false);
    expect(store.error()).toContain('already named "EarlyArrivalBP"');
    expect(store.dirty()).toBe(true);
  });

  it('turns a 409 into a conflict with a reload prompt, keeping the edits', async () => {
    const { store, api } = setup();
    await store.load('7');
    store.edit((d) => setNodeText(d, 'n5', 'Mine'));
    api.update.mockReturnValue(throwError(() => httpError(409, { error: 'stale', code: 'CONFLICT', updatedAt: '2026-10-14T11:00:00.000Z' })) as never);
    expect(await store.save()).toBe(false);
    expect(store.conflict()).toBe(true);
    expect(store.error()).toBe(CONFLICT_MESSAGE);
    expect(store.dirty()).toBe(true);

    // Reload replaces: the other tab's version wins and the conflict clears.
    const theirs = sampleCase({ definition: sampleDefinition({ updatedAt: '2026-10-14T11:00:00.000Z' }) });
    api.get.mockReturnValue(of({ process: theirs }) as never);
    await store.reload('replace');
    expect(store.conflict()).toBe(false);
    expect(store.dirty()).toBe(false);
    expect(store.draft().updatedAt).toBe('2026-10-14T11:00:00.000Z');
  });

  it('shows the backend message for a 400 (e.g. item name changed after deploy)', async () => {
    const { store, api } = setup();
    await store.load('7');
    store.patchSettings({ itemName: 'Other' });
    api.update.mockReturnValue(throwError(() => httpError(400, { error: 'itemName is immutable after the first deploy', code: 'IMMUTABLE' })) as never);
    await store.save();
    expect(store.error()).toBe('itemName is immutable after the first deploy');
    expect(store.conflict()).toBe(false);
  });

  it('keeps edits typed while a save was in flight', async () => {
    const { store, api } = setup();
    await store.load('7');
    const reply = new Subject<{ process: ProcessCase }>();
    api.update.mockReturnValue(reply as never);
    store.edit((d) => setNodeText(d, 'n5', 'first'));
    const saving = store.save();
    store.edit((d) => setNodeText(d, 'n6', 'typed during save'));
    const saved = sampleCase({ definition: sampleDefinition({ updatedAt: 'T2', nodes: sampleDefinition().nodes.map((n) => (n.id === 'n5' ? { ...n, text: 'first' } : n)) }) });
    reply.next({ process: saved });
    reply.complete();
    await saving;
    expect(store.draft().nodes.find((n) => n.id === 'n6')!.text).toBe('typed during save');
    expect(store.draft().updatedAt).toBe('T2');
    expect(store.dirty()).toBe(true);
  });

  it('merging a server update keeps local edits, and only advances updatedAt if the tree is unchanged there', () => {
    const { store } = setup();
    store.applyCase(sampleCase(), 'replace');
    store.edit((d) => setNodeText(d, 'n5', 'local'));

    // Same tree on the server, new stamp (e.g. a node was confirmed): adopt the stamp.
    store.applyCase(sampleCase({ definition: sampleDefinition({ updatedAt: 'T2' }) }), 'merge');
    expect(store.draft().updatedAt).toBe('T2');
    expect(store.draft().nodes.find((n) => n.id === 'n5')!.text).toBe('local');

    // The tree changed elsewhere: keep the old stamp so the next save gets a 409.
    const other = sampleDefinition({ updatedAt: 'T3', nodes: sampleDefinition().nodes.map((n) => (n.id === 'n4' ? { ...n, text: 'theirs' } : n)) });
    store.applyCase(sampleCase({ definition: other }), 'merge');
    expect(store.draft().updatedAt).toBe('T2');
    expect(store.draft().nodes.find((n) => n.id === 'n4')!.text).toBe('Receive the shipment as normal');
  });

  it('debounces validation: a burst of edits sends one request with the last tree', () => {
    vi.useFakeTimers();
    const { store, api } = setup();
    store.applyCase(sampleCase(), 'replace');
    store.edit((d) => setNodeText(d, 'n5', 'a'));
    store.edit((d) => setNodeText(d, 'n5', 'ab'));
    store.edit((d) => setNodeText(d, 'n5', 'abc'));
    vi.advanceTimersByTime(VALIDATE_DEBOUNCE_MS - 1);
    expect(api.validate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(api.validate).toHaveBeenCalledTimes(1);
    const [def, id] = api.validate.mock.calls[0] as unknown as [{ nodes: { id: string; text: string }[] }, string | null];
    expect(def.nodes.find((n) => n.id === 'n5')!.text).toBe('abc');
    // The case id goes along, so the process's own item name is not reported as taken.
    expect(id).toBe(sampleCase().id);
  });

  it('keeps the last report and shows the message when validation fails', () => {
    vi.useFakeTimers();
    const { store, api } = setup();
    store.applyCase(sampleCase(), 'replace');
    api.validate.mockReturnValue(throwError(() => httpError(400, { error: 'itemName: Required', code: 'VALIDATION' })) as never);
    store.scheduleValidate();
    vi.advanceTimersByTime(VALIDATE_DEBOUNCE_MS);
    expect(store.validationError()).toBe('itemName: Required');
    expect(store.validation()).toEqual(okValidation());
  });

  it('drops the selection when its node is deleted by an edit', () => {
    const { store } = setup();
    store.applyCase(sampleCase(), 'replace');
    store.select({ kind: 'node', id: 'n5' });
    store.edit((d) => changeKind(d, 'n3', 'leaf'));
    expect(store.selection()).toBeNull();
  });

  it('returns a refusal instead of applying an invalid edit', () => {
    const { store } = setup();
    store.applyCase(sampleCase(), 'replace');
    const before = store.draft();
    expect(store.edit((d) => changeKind(d, 'n1', 'leaf'))).toMatch(/Start/);
    expect(store.draft()).toBe(before);
  });

  it('refuses node operations on an unsaved process', async () => {
    const { store } = setup();
    store.startNew();
    const res = await store.confirm('n2', {});
    expect(res).toEqual({ ok: false, error: 'Save the process first.' });
  });

  it('toInput / sameDefinition ignore the layout and stamp', () => {
    const a = toInput(sampleDefinition());
    const b = { ...a, updatedAt: 'other', layout: { n1: { x: 1, y: 1 } } };
    expect(sameDefinition(a, b)).toBe(true);
    expect(sameDefinition(a, { ...a, poolSize: 3 })).toBe(false);
  });
});

describe('DeployFlow', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('saves unsaved edits before computing the plan', async () => {
    const { store, flow, api } = setup();
    store.applyCase(sampleCase(), 'replace');
    store.edit((d) => setNodeText(d, 'n5', 'x'));
    await flow.start();
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.plan).toHaveBeenCalledWith('7');
    expect(flow.open()).toBe(true);
  });

  it('does not plan when the save fails', async () => {
    const { store, flow, api } = setup();
    store.applyCase(sampleCase(), 'replace');
    store.edit((d) => setNodeText(d, 'n5', 'x'));
    api.update.mockReturnValue(throwError(() => httpError(409, { error: 'stale', code: 'CONFLICT', updatedAt: '2026-10-14T11:00:00.000Z' })) as never);
    expect(await flow.start()).toBe(false);
    expect(api.plan).not.toHaveBeenCalled();
    expect(flow.open()).toBe(false);
  });

  it('deploys with the approved planHash and only the options chosen', async () => {
    const { store, flow, api } = setup();
    store.applyCase(sampleCase(), 'replace');
    await flow.start();
    await flow.deploy({ overrideDrift: false });
    expect(api.deploy).toHaveBeenCalledWith('7', { planHash: 'sha256:9c1e' });
    expect(flow.result()?.ok).toBe(true);
  });

  it('replaces the plan with the one in a 409 body and asks for a fresh review', async () => {
    const { store, flow, api } = setup();
    store.applyCase(sampleCase(), 'replace');
    await flow.start();
    const fresh = samplePlan({ planHash: 'sha256:new', warnings: [{ code: 'ANALYSES_RUNNING', detail: '1 running' }] });
    api.deploy.mockReturnValue(throwError(() => httpError(409, { error: 'plan changed', code: 'PLAN_CHANGED', plan: fresh })) as never);
    expect(await flow.deploy({ overrideDrift: false })).toBe(false);
    expect(flow.plan()?.planHash).toBe('sha256:new');
    expect(flow.notice()).toBe(PLAN_CHANGED_NOTICE);
    expect(flow.error()).toBeNull();
  });

  it('shows a 409 without a plan as an error', async () => {
    const { store, flow, api } = setup();
    store.applyCase(sampleCase(), 'replace');
    await flow.start();
    api.deploy.mockReturnValue(throwError(() => httpError(409, { error: 'Another deploy is running.', code: 'BUSY' })) as never);
    await flow.deploy({ overrideDrift: false });
    expect(flow.error()).toBe('Another deploy is running.');
    expect(flow.plan()?.planHash).toBe('sha256:9c1e');
  });

  it('reports a failed executor result and reloads the case', async () => {
    const { store, flow, api } = setup();
    store.applyCase(sampleCase(), 'replace');
    await flow.start();
    api.deploy.mockReturnValue(of({ ok: false, caseId: '7', mode: 'update', rev: null, state: 'failed', steps: [], error: 'Dry-compile failed' }) as never);
    expect(await flow.deploy({ overrideDrift: false })).toBe(false);
    expect(flow.error()).toBe('Dry-compile failed');
    expect(api.get).toHaveBeenCalled();
  });
});
