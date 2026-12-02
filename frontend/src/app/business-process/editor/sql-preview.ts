/**
 * The Run SQL preview of a resolved decision, in a window opened from ▶ on its SQL
 * (design §10.3). A run on a
 * chosen record at a reference time shows the value and the branch it takes
 * (highlighted on the canvas), where the record came from, the decision values above it,
 * clauses, the rows behind it, outputs and warnings. Test is that run: when the
 * decision is due (a draft, or a tested node that needs testing again) it also
 * marks it tested — its SQL frozen, recorded with the record and time it ran on.
 *
 * "SQL this preview runs" (collapsed: it is mostly the decision's own SQL) shows
 * every query the run executes, with the values it bound. The decision SQL is
 * edited under Decision details; the rows (evidence) SQL is edited here — kept
 * with the node, with Reset to derived.
 *
 * Flags are not a section of their own: what they mean is told with the result (a
 * fixed date as a note; no data and a slow query in the messages the result
 * already shows), and the Test accepts them. A query over 5 s (VERY_SLOW) can
 * never be marked tested.
 */
import { ChangeDetectionStrategy, Component, OnDestroy, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ProcessService } from '../../services/process.service';
import type { NodeLogic, NodeLogicMap, PreviewResult, RecordOption, SqlFlag, NodeParameter } from '../../services/process.models';
import { outputSqlSummary, rowsSqlSummary } from '../sql-summaries';
import { errorMessage } from '../process-errors';
import { BUILT_IN_HINT, formatMs } from '../process-state';
import { answerBlocks, paramRows, pendingFlags, type ParamRow } from '../sql-display';
import { SqlCodeComponent } from '../sql-code';
import { SqlEditorComponent } from '../sql-editor';
import { RECORD_LIST_SIZE, RecordPickerComponent } from '../record-picker';
import { findNode } from '../tree-ops';
import { ProcessEditorStore } from './process-editor.store';
import { offPathText } from './off-path';
import { NodeNamePipe, WithNodeNamesPipe, nodeRef, withNodeNames } from '../node-name';
import { STAND_IN_PREFIX, noDataText, standInValues } from './no-data';

type Busy = 'run' | 'save' | null;
const SEARCH_DEBOUNCE_MS = 250;
const RECONFIRMABLE = new Set(['re-test', 're-preview', 're-confirm']);
/** Flags a Test accepts, since its result tells them; VERY_SLOW never can be. */
const ACCEPTED_BY_TEST: ReadonlySet<string> = new Set(['FIXED_DATE', 'NO_DATA']);

/** SCO's "YYYY-MM-DD HH:MM:SS" as a datetime-local value ("YYYY-MM-DDTHH:MM"). */
export function toInputValue(scoTime: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(scoTime.trim());
  return m ? `${m[1]}T${m[2]}` : '';
}

/**
 * The As-of to send: SCO local wall-clock time exactly as typed — never converted
 * from the browser's time zone (SCO's may differ). Untouched → undefined, so the
 * backend uses SCO's current time when the query runs.
 */
export function asOfParam(value: string, touched: boolean): string | undefined {
  return touched && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value.trim()) ? value.trim() : undefined;
}

@Component({
  selector: 'app-sql-preview',
  standalone: true,
  imports: [SqlCodeComponent, SqlEditorComponent, RecordPickerComponent, NodeNamePipe, WithNodeNamesPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './sql-preview.html',
  styleUrls: ['../bp-common.css', './inspector.css', './sql-preview.css'],
})
export class SqlPreviewComponent implements OnDestroy {
  private readonly store = inject(ProcessEditorStore);
  /** The shipped sample: its rows SQL is read-only (Test still runs). */
  readonly ro = this.store.readOnly;
  readonly builtInHint = BUILT_IN_HINT;
  private readonly api = inject(ProcessService);

  readonly nodeId = input.required<string>();
  /** The parameters this node's SQL may use (explained in the list under each SQL, offered after ":"); null until read. */
  readonly parameters = signal<NodeParameter[] | null>(null);
  private readonly loadParameters = effect(() => {
    const id = this.nodeId();
    this.store.caseData(); // a save or a test can change what the node may use
    untracked(() => {
      void this.store.nodeParameters(id).then((p) => {
        if (this.nodeId() === id) this.parameters.set(p);
      });
    });
  });

  readonly busy = signal<Busy>(null);
  readonly error = signal<string | null>(null);
  readonly record = signal('');
  /** SCO local time for :run_now; starts at SCO's now. */
  readonly asOf = signal('');
  /** The reference time to test at (shown with "Pick a time"); with "Now", SCO's clock when the Test runs. */
  /** "Pick a time" is on: Test runs as of `asOf`; off ("Now"), SCO's clock when the Test runs. */
  readonly asOfTouched = signal(false);
  readonly records = signal<RecordOption[]>([]);
  readonly recordsLoaded = signal(false);
  readonly recordsLoading = signal(false);
  /** The user chose the record; until then the backend picks it (and says how). */
  readonly recordTouched = signal(false);
  readonly evidenceEditing = signal(false);
  readonly evidenceText = signal('');
  /** "SQL this preview runs": collapsed by default (it is mostly the decision's own SQL). */
  readonly sqlOpen = signal(false);

  readonly node = computed(() => findNode(this.store.draft(), this.nodeId()) ?? null);
  readonly dirty = this.store.dirty;
  readonly saved = computed(() => !this.store.isNew());
  readonly draftLogic = computed<NodeLogic | null>(() => this.store.caseData()?.drafts[this.nodeId()] ?? null);
  readonly logic = computed<NodeLogic | null>(() => this.draftLogic() ?? this.store.caseData()?.nodeLogic[this.nodeId()] ?? null);
  readonly status = computed(() => this.store.caseData()?.nodeStatus[this.nodeId()] ?? null);
  readonly preview = computed(() => this.store.previews()[this.nodeId()] ?? null);
  /** The decision's own answer SQL, one per clause of a compound If (what Reset goes back to). */
  readonly decisionAnswers = computed(() => {
    const l = this.logic();
    return l ? answerBlocks(l.query, this.nodeId()) : [];
  });
  /** The answer queries the preview runs (the decision's), with the last run's parameters. */
  readonly answerQueries = computed(() => {
    const p = this.preview();
    return this.decisionAnswers().map((b, i) => ({
      i,
      title: b.title.startsWith('SQL used by ') ? 'Decision SQL' : b.title,
      sql: b.sql,
      params: p ? (p.clauses?.length ? (p.clauses[i]?.params ?? []) : p.answer.params) : [],
    }));
  });
  /** Every node's logic as the editor has it (drafts win), for summaries that name other decisions. */
  private readonly allLogic = computed<NodeLogicMap>(() => ({ ...(this.store.caseData()?.nodeLogic ?? {}), ...(this.store.caseData()?.drafts ?? {}) }));
  /** What the rows query shows, in plain words. */
  readonly rowsWhat = computed(() => {
    const l = this.logic();
    return l ? rowsSqlSummary(l, this.allLogic(), this.store.draft().binding.impactedObjectType) : null;
  });

  /** A run's bound parameters as marker → value, for the parameter list under a SQL block. */
  valuesOf(params: readonly { source: string; value: string }[] | undefined): Record<string, string> | null {
    if (!params?.length) return null;
    return Object.fromEntries(paramRows(params).map((r) => [r.marker, r.value]));
  }

  /** Parameters by the marker the SQL shows (not by position), once each. */
  rows(params: readonly { source: string; value: string }[] | undefined): ParamRow[] {
    return paramRows(params ?? []);
  }

  /** A parameter or earlier value as shown: an empty one says so. */
  shownValue(v: string): string {
    return v === '' ? '(empty)' : v;
  }

  /** An earlier result: without data, yes/no decisions are not evaluated (only values get stand-ins). */
  readonly nodeRefOf = nodeRef;

  ancestorValue(value: string): string {
    if (value !== '') return value;
    return this.preview()?.noData ? 'not evaluated (no data)' : '(none)';
  }
  /** The bound table is empty: the preview ran on stand-ins; say what that checked and what it could not. */
  readonly noData = computed(() => {
    const p = this.preview();
    if (!p?.noData) return null;
    const t = noDataText(this.nodeId(), p.noData, p.value);
    return { headline: withNodeNames(t.headline), checked: withNodeNames(t.checked), notChecked: withNodeNames(t.notChecked) };
  });
  readonly standIns = computed(() => standInValues(this.preview()?.noData));
  /** Each named output's SQL: what the last run executed, else the stored one. */
  readonly outputSql = computed(() => {
    const l = this.logic();
    return (l?.outputs ?? []).map((o) => ({
      name: o.name,
      sql: this.preview()?.outputSql?.[o.name]?.markedSql ?? o.sql,
      params: this.preview()?.outputSql?.[o.name]?.params ?? [],
      what: l ? outputSqlSummary(l, o.name, this.allLogic()) : null,
    }));
  });
  /** The decision has a rows (evidence) query, stored or in the last run. */
  readonly hasEvidenceSql = computed(() => !!this.logic()?.evidence || !!this.preview()?.evidence);
  /** How many queries "SQL this preview runs" lists: the answers, the rows, the outputs. */
  readonly runQueryCount = computed(() => this.answerQueries().length + (this.hasEvidenceSql() ? 1 : 0) + this.outputSql().length);
  /** The rows query's parameters as the last run bound them. */
  readonly evidenceParams = computed(() => this.preview()?.evidence?.params ?? []);
  /** The rows query: what the last run executed, else the stored one. */
  readonly evidenceSql = computed(() => this.preview()?.evidence?.markedSql ?? this.logic()?.evidence ?? '');
  readonly evidenceEdited = computed(() => !!this.logic()?.evidenceEdited);
  /** The impacted object type, for the "Impacted object uid" field. */
  readonly boundType = computed(() => this.store.draft().binding.impactedObjectType || 'record');
  /** The record field's label: "Sample impacted SupplyShipment uid". */
  readonly recordLabel = computed(() => `Sample impacted ${this.store.draft().binding.impactedObjectType || 'object'} uid`);
  readonly recordsEmpty = computed(() => this.recordsLoaded() && this.records().length === 0);

  /** The record's real run never reaches this node: say what the preview did and did not test. */
  readonly offPath = computed(() => {
    const p = this.preview();
    if (!p?.offPath) return null;
    const t = offPathText(this.nodeId(), p.offPath);
    return { headline: withNodeNames(t.headline), detail: withNodeNames(t.detail) };
  });

  readonly flags = computed<SqlFlag[]>(() => {
    const byCode = new Map<string, SqlFlag>();
    for (const f of [...(this.logic()?.flags ?? []), ...(this.preview()?.flags ?? [])]) {
      const prev = byCode.get(f.code);
      byCode.set(f.code, prev?.acceptedAt ? prev : f);
    }
    return [...byCode.values()];
  });
  readonly pendingFlags = computed(() => pendingFlags(this.flags()));
  /** Over 5 s: every analysis would run it, so it can never be marked tested. */
  readonly tooSlow = computed(() => this.pendingFlags().includes('VERY_SLOW'));

  /**
   * The flags told with the result, as notes — except what the result already says
   * (the no-data box for NO_DATA, the timing warning for SLOW / VERY_SLOW).
   */
  readonly flagNotes = computed<{ code: string; text: string; tone: 'warn' | 'error' | 'info' }[]>(() => {
    const p = this.preview();
    if (!p) return [];
    const timed = p.warnings.some((w) => w.startsWith('The query took'));
    return this.flags()
      .filter((f) => !f.acceptedAt)
      .filter((f) => !(f.code === 'NO_DATA' && p.noData) && !((f.code === 'SLOW' || f.code === 'VERY_SLOW') && timed))
      .map((f) => {
        switch (f.code) {
          case 'FIXED_DATE':
            return {
              code: f.code,
              tone: 'warn' as const,
              text: `${f.detail} Every analysis would use that date, not the day it runs. If you meant the day of the run, give feedback under ⓘ.`,
            };
          case 'VERY_SLOW':
            return { code: f.code, tone: 'error' as const, text: `${f.detail} It cannot be marked tested: simplify the question (ⓘ → Feedback).` };
          default:
            return { code: f.code, tone: f.code === 'NO_DATA' ? ('warn' as const) : ('info' as const), text: f.detail };
        }
      });
  });

  /**
   * Test marks the decision tested: a draft, a tested node that needs testing again,
   * or one tested while there were no records ("Tested · no data") — its new test,
   * on a real record once there is data, replaces the stand-in one. (The editor
   * does not know the table now has records; only the deploy plan checks.)
   */
  readonly marksTested = computed(() => {
    if (this.draftLogic()) return true;
    const s = this.status();
    return !!s && (RECONFIRMABLE.has(s.status) || (s.status === 'confirmed' && !!s.noData));
  });
  readonly canTest = computed(() => !this.busy() && !this.dirty() && !!this.logic());
  /** What Test will do, or why it cannot mark the decision tested. */
  readonly testHint = computed(() => {
    if (this.dirty()) return 'Save your changes first: the SQL is tested against the saved tree.';
    if (this.tooSlow()) return 'The query takes over 5 s, so it cannot be marked tested: simplify the question.';
    return '';
  });
  /** The rows SQL was saved (or reset) since the last run: the rows shown are the old SQL's. */
  readonly evidenceSaved = signal(false);
  /** Set after a Test marked the decision tested (the result shows a Tested badge). */
  readonly justTested = signal(false);

  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private loadedFor = '';

  constructor() {
    // A different node or bound type: reset the panel and load its record list.
    effect(() => {
      const id = this.nodeId();
      const type = this.store.draft().binding.impactedObjectType;
      const key = `${this.store.caseId()}|${id}|${type}`;
      if (key === this.loadedFor) return;
      this.loadedFor = key;
      this.resetFor(id);
      void this.loadRecords(type, '', true);
    });
  }

  /** SCO's current local time, as the date picker's starting point. */
  private async loadScoNow(): Promise<void> {
    try {
      const { now } = await firstValueFrom(this.api.scoNow());
      if (!this.asOf()) this.asOf.set(toInputValue(now));
    } catch {
      // Left blank: the user types the time.
    }
  }

  /** "Now": no fixed time; each Test uses SCO's clock when it runs. */
  useNow(): void {
    this.asOfTouched.set(false);
  }

  /** "Pick a time": show the date picker, starting from SCO's current time (or the time picked before). */
  pickTime(): void {
    this.asOfTouched.set(true);
    if (!this.asOf()) void this.loadScoNow();
  }

  onAsOfInput(value: string): void {
    this.asOf.set(value);
  }

  ngOnDestroy(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
  }

  private resetFor(id: string): void {
    this.error.set(null);
    this.sqlOpen.set(false);
    // Shown, not sent: the backend reuses this record itself and says so (PreviewTargetInfo).
    const stored = (this.store.caseData()?.drafts[id] ?? this.store.caseData()?.nodeLogic[id])?.preview?.record ?? '';
    this.record.set(stored.startsWith(STAND_IN_PREFIX) ? '' : stored);
    this.recordTouched.set(false);
    this.evidenceEditing.set(false);
  }

  private async loadRecords(type: string, search: string, setDefault: boolean): Promise<void> {
    if (!type || !this.saved()) return;
    this.recordsLoading.set(true);
    try {
      const page = await firstValueFrom(this.api.records(type, search, RECORD_LIST_SIZE));
      this.records.set(page.records);
      if (!search) this.recordsLoaded.set(true);
      if (setDefault && !this.record()) this.record.set(page.defaultRecord ?? page.records[0]?.uid ?? '');
    } catch (err) {
      this.error.set(errorMessage(err, 'Could not load records to preview on.'));
    } finally {
      this.recordsLoading.set(false);
    }
  }

  /** The uid, typed or picked from the list. */
  onRecordInput(value: string): void {
    this.record.set(value);
    this.recordTouched.set(value.trim() !== '');
  }

  /** The picker's text changed (or it opened): search SCO for matching records. */
  onRecordSearch(text: string): void {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    const type = this.store.draft().binding.impactedObjectType;
    this.searchTimer = setTimeout(() => void this.loadRecords(type, text, false), SEARCH_DEBOUNCE_MS);
  }

  /**
   * Test: run the preview and, when the decision is due (a draft, or a tested node
   * that needs testing again), mark it tested on this record and time. An error,
   * or a query over 5 s, only shows the result.
   */
  async run(): Promise<void> {
    await this.withBusy('run', async () => {
      this.justTested.set(false);
      this.evidenceSaved.set(false);
      const ok = await this.runNow();
      const p = this.preview();
      if (!ok || !p || p.answer.error || this.tooSlow() || !this.marksTested()) return;
      await this.markTested(p);
    });
  }

  private async markTested(p: PreviewResult): Promise<void> {
    const accepted = [...new Set([...this.pendingFlags(), ...(p.noData ? ['NO_DATA'] : [])])].filter((c) => ACCEPTED_BY_TEST.has(c));
    const res = await this.store.confirm(this.nodeId(), {
      ...(accepted.length ? { acceptFlags: accepted } : {}),
      // Record exactly this run as the decision's test — a draft's, or a tested node's run again.
      testedOn: { record: p.record, asOf: p.asOf },
    });
    if (!res.ok) {
      this.error.set(res.error.replace('cannot be confirmed yet', 'cannot be marked tested yet'));
      return;
    }
    this.justTested.set(true);
  }

  private async runNow(): Promise<boolean> {
    const res = await this.store.preview(this.nodeId(), { ...this.runExtras(), useDraft: !!this.draftLogic() });
    if (!res.ok) this.error.set(res.error);
    else this.showRanOn(res.value);
    return res.ok;
  }

  /** After a run the backend chose (untouched field): show the record it actually ran on. */
  private showRanOn(p: PreviewResult | undefined): void {
    if (p && !this.recordTouched() && !p.noData) this.record.set(p.record);
  }

  /**
   * Only what the user chose is sent; otherwise the backend picks the record (the
   * last preview's, else the newest issue's, …) and the time (SCO's now) and says why.
   */
  private runExtras(): { record?: string; asOf?: string } {
    const asOf = asOfParam(this.asOf(), this.asOfTouched());
    const record = this.recordTouched() ? this.record().trim() : '';
    return { ...(record ? { record } : {}), ...(asOf ? { asOf } : {}) };
  }

  // ── Evidence SQL ────────────────────────────────────────────────────

  startEditEvidence(): void {
    this.evidenceText.set(this.logic()?.evidence ?? '');
    this.evidenceEditing.set(true);
    this.sqlOpen.set(true);
  }

  async saveEvidence(): Promise<void> {
    const sql = this.evidenceText().trim();
    if (!sql) return;
    await this.applyEvidence(sql);
  }

  async resetEvidence(): Promise<void> {
    await this.applyEvidence(null);
  }

  /** Save (or reset) the rows SQL only: the user runs it again when they want to see its rows. */
  private async applyEvidence(sql: string | null): Promise<void> {
    await this.withBusy('save', async () => {
      const res = await this.store.setEvidence(this.nodeId(), sql);
      if (!res.ok) {
        this.error.set(res.error);
        return;
      }
      this.evidenceEditing.set(false);
      this.evidenceSaved.set(true);
    });
  }

  private async withBusy(kind: Busy, fn: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(kind);
    this.error.set(null);
    try {
      await fn();
    } finally {
      this.busy.set(null);
    }
  }

  // ── Display helpers ─────────────────────────────────────────────────

  readonly formatMs = formatMs;

  resultLine(): string {
    const p = this.preview();
    if (!p) return '';
    const value = p.value === '' ? '(no value)' : p.value;
    if (p.outcome === 'nodata') return 'not previewed on data (no records)';
    if (p.outcome === 'undetermined') return `${value} → Undetermined: the analysis would recommend a manual review`;
    if (p.outcome === 'nomatch' || !p.edge) return `${value} → matches no branch: "no rule matched"`;
    return `${value} → follows the ${p.edge.label || 'unlabelled'} branch to ${p.edge.to}`;
  }

  cell(row: Record<string, unknown>, col: string): string {
    const v = row[col];
    if (v === null || v === undefined) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }

  outputs(): [string, string][] {
    return Object.entries(this.preview()?.outputs ?? {});
  }
}
