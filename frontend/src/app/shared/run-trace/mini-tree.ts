import { nodeName } from '../../business-process/node-name';
import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import type { MiniNode, MiniTreeLayout } from './mini-tree-layout';
import type { TracePath } from './trace-path';
import { nameAnchor } from '../node-shape';

/**
 * The read-only mini tree of the revision that ran: visited nodes filled, the
 * current node pulsing with its elapsed time, taken edges highlighted with their
 * answers. Nothing here is interactive — editing lives on the Business Process page.
 *
 * Hovering a node, a branch label or a result shows its full text at once (an SVG <title>
 * waits seconds): a hint that follows the pointer, fixed to the window so the tree's own
 * scroll area never clips it.
 */
/** The hint's widest (its CSS max-width), and the room it needs under the pointer. */
const HINT_MAX_WIDTH = 320;
const HINT_ROOM_BELOW = 120;

@Component({
  selector: 'app-run-trace-tree',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <svg class="mt-svg" role="img" [attr.aria-label]="ariaLabel()"
         [attr.viewBox]="'0 0 ' + layout().width + ' ' + layout().height"
         [attr.width]="layout().width" [attr.height]="layout().height">
      <defs>
        <marker id="mt-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" class="mt-arrow"></path>
        </marker>
        <marker id="mt-arrow-taken" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" class="mt-arrow mt-arrow--taken"></path>
        </marker>
      </defs>

      @for (e of layout().edges; track e.id) {
        <g class="mt-edge" [class.mt-edge--taken]="path().takenEdges.has(e.id)" [attr.data-edge]="e.id">
          <path class="mt-edge-line" [attr.d]="e.d"
                [attr.marker-end]="path().takenEdges.has(e.id) ? 'url(#mt-arrow-taken)' : 'url(#mt-arrow)'"></path>
          @if (e.shortLabel) {
            <g class="mt-hover" [attr.transform]="'translate(' + e.labelX + ',' + e.labelY + ')'"
               (mouseenter)="showHint($event, e.label)" (mousemove)="moveHint($event)" (mouseleave)="hideHint()">
              <rect class="mt-edge-chip" x="-34" y="-8" width="68" height="16" rx="8"></rect>
              <text class="mt-edge-text" text-anchor="middle" dy="3.5">{{ e.shortLabel }}</text>
            </g>
          }
        </g>
      }

      @for (n of layout().nodes; track n.id) {
        <g [attr.data-node]="n.id" [attr.class]="nodeClass(n)"
           [attr.transform]="'translate(' + n.x + ',' + n.y + ')'"
           (mouseenter)="showHint($event, nodeHint(n))" (mousemove)="moveHint($event)" (mouseleave)="hideHint()">
          @if (n.shape) {
            <polygon class="mt-box" [attr.points]="n.shape"></polygon>
          } @else {
            <rect class="mt-box" [attr.width]="n.width" [attr.height]="n.height"
                  [attr.rx]="n.kind === 'leaf' ? 18 : 6"></rect>
          }
          <!-- Its name outside its top-left corner (a diamond's: its upper-left edge), as on the design canvas. -->
          @if (nameAt(n); as a) {
            <text class="mt-name" [attr.x]="a.x" [attr.y]="a.y" [attr.text-anchor]="a.hang === 'tucked' ? 'end' : 'start'" aria-hidden="true">{{ nodeName(n.id) }}</text>
          }
          @for (line of n.lines; track $index) {
            <text class="mt-text" [attr.x]="n.width / 2" text-anchor="middle"
                  [attr.y]="textY(n, $index)">{{ line }}</text>
          }
          @if (path().results.get(n.id); as value) {
            <g class="mt-hover" [attr.transform]="'translate(' + (n.width - 4) + ',' + (n.kind === 'if' ? n.height / 2 - 20 : -6) + ')'"
               (mouseenter)="showHint($event, answeredBy(n, value))" (mouseleave)="showHint($event, nodeHint(n))">
              <rect class="mt-badge" x="-44" y="-7" width="48" height="14" rx="7"></rect>
              <text class="mt-badge-text" x="-20" text-anchor="middle" dy="3.5">{{ shortValue(value) }}</text>
            </g>
          }
          @if (path().current === n.id && elapsed()) {
            <text class="mt-elapsed" [attr.x]="n.width / 2" text-anchor="middle"
                  [attr.y]="n.height + 12">{{ elapsed() }}</text>
          }
        </g>
      }
    </svg>
    @if (hint(); as h) {
      <div class="mt-hint" role="tooltip" data-testid="mini-tree-hint" [class.mt-hint--above]="h.above" [style.left.px]="h.left" [style.top.px]="h.top">{{ h.text }}</div>
    }
  `,
  styleUrl: './mini-tree.css',
})
export class MiniTreeComponent {
  readonly layout = input.required<MiniTreeLayout>();
  readonly path = input.required<TracePath>();
  /** Elapsed time of the running node ("12 s"), shown under it. */
  readonly elapsed = input<string | null>(null);

  readonly ariaLabel = computed(() => {
    const visited = this.path().visited.size;
    return `Decision tree of the revision that ran: ${visited} of ${this.layout().nodes.length} nodes visited`;
  });

  nodeClass(n: MiniNode): string {
    const p = this.path();
    const states = [
      p.visited.has(n.id) ? 'mt-node--visited' : '',
      p.current === n.id ? 'mt-node--current' : '',
      p.failed === n.id ? 'mt-node--failed' : '',
      p.undetermined.has(n.id) ? 'mt-node--undetermined' : '',
    ].filter(Boolean);
    return ['mt-node', `mt-node--${n.kind}`, ...states].join(' ');
  }

  textY(n: MiniNode, index: number): number {
    const lineHeight = 14;
    const top = (n.height - n.lines.length * lineHeight) / 2;
    return top + lineHeight * index + 10.5;
  }

  readonly nodeName = nodeName;

  /** The hovered node's, label's or result's full text, where the pointer is (window coordinates). */
  readonly hint = signal<{ text: string; left: number; top: number; above: boolean } | null>(null);

  /** Where the node's name goes, in the node's own coordinates (its baseline). */
  nameAt(n: MiniNode): { x: number; y: number; hang: 'above' | 'tucked' } {
    const a = nameAnchor(n.kind, { x: 0, y: 0, width: n.width, height: n.height });
    return { x: a.x, y: a.y - 2, hang: a.hang };
  }

  /** A result badge on hover: who chose a human decision's option, else what the node output. */
  answeredBy(n: MiniNode, value: string): string {
    if (n.kind === 'workflow') {
      const who = this.path().deciders.get(n.id);
      return `${who ?? 'A person'} answered ${value}`;
    }
    return `${nodeName(n.id)} output: ${value}`;
  }

  /** A node's full text (its name is on its label already). */
  nodeHint(n: MiniNode): string {
    return n.text;
  }

  showHint(ev: MouseEvent, text: string): void {
    this.hint.set({ text, ...this.placeHint(ev) });
  }

  moveHint(ev: MouseEvent): void {
    const h = this.hint();
    if (h) this.hint.set({ ...h, ...this.placeHint(ev) });
  }

  hideHint(): void {
    this.hint.set(null);
  }

  /** Below and right of the pointer; kept inside the window (above it near the bottom). */
  private placeHint(ev: MouseEvent): { left: number; top: number; above: boolean } {
    const w = ev.view?.innerWidth ?? 1280;
    const h = ev.view?.innerHeight ?? 800;
    const above = ev.clientY > h - HINT_ROOM_BELOW;
    return { left: Math.max(4, Math.min(ev.clientX + 12, w - HINT_MAX_WIDTH - 8)), top: above ? ev.clientY - 12 : ev.clientY + 16, above };
  }

  shortValue(value: string): string {
    return value.length > 8 ? `${value.slice(0, 7)}…` : value;
  }
}
