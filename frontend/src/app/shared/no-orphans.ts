/**
 * Hover hints never end with a line of one or two words: the last words of each line
 * of a hint are joined by non-breaking spaces, so when the text wraps, the new line
 * takes at least that many words.
 *
 * `appNoOrphans` on a container applies it to every hint inside it — the help cards
 * (each bullet, title and footer) and the `data-tooltip` bubbles — and to the lines of
 * its windows (the deploy plan, a node's windows), and again whenever Angular changes
 * their text or a tooltip's attribute.
 */
import { Directive, ElementRef, type OnDestroy, type OnInit, inject } from '@angular/core';

/** How many words a wrapped line ends with, at least. */
export const MIN_LINE_WORDS = 3;

const NBSP = '\u00A0';
/** A gap between words: spaces, already-joined ones included (so a second pass changes nothing). */
const GAP = /[ \t\n\r\u00A0]+/g;
/** The lines of a help card, a plain hint's text, and the text of a window (the plan, a node's windows). */
const BLOCKS = [
  '.ni-card li', '.ni-card p', '.ni-card__title', '.ni-card__sub', '.ni-card__foot', '.ni-tip__text:not(.ni-card)',
  '.pd-modal li', '.pd-modal p',
  // A node's line in a window: its text wraps in its own column, so it is joined on its own.
  '.pd-modal .pd-node-item__text',
  // A line led by an icon (⚠, ⛔, ✓): its text, without the icon.
  '.pd-modal .pd-icon-item__text',
].join(', ');

/** A hint string with its last `words` words joined: "a b c d e" → "a b c\u00A0d\u00A0e". */
export function glueLastWords(text: string, words = MIN_LINE_WORDS): string {
  const end = text.trimEnd().length;
  const gaps = [...text.slice(0, end).matchAll(GAP)].filter((m) => m.index > 0 && text.slice(0, m.index).trim() !== '');
  let out = text;
  for (const m of gaps.slice(-(words - 1)).reverse()) out = out.slice(0, m.index) + NBSP + out.slice(m.index + m[0].length);
  return out;
}

interface Segment {
  node: Text;
  start: number;
  end: number;
}

/** The gaps between the words of an element's text, each as the stretches of text nodes it covers. */
function gapsOf(el: Element): Segment[][] {
  const nodes: Text[] = [];
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  const gaps: Segment[][] = [];
  let open: Segment[] | null = null;
  let seenWord = false;
  for (const node of nodes) {
    const text = node.data;
    let i = 0;
    while (i < text.length) {
      const space = /[ \t\n\r\u00A0]/.test(text[i]!);
      let j = i;
      while (j < text.length && /[ \t\n\r\u00A0]/.test(text[j]!) === space) j++;
      if (space) {
        // A gap counts only between two words: not before the first one.
        if (seenWord) (open ??= []).push({ node, start: i, end: j });
      } else {
        if (open) gaps.push(open);
        open = null;
        seenWord = true;
      }
      i = j;
    }
  }
  // An open gap here is trailing space after the last word: not between words.
  return gaps;
}

/** Join the last `words` words of an element's text, across its text nodes and inline elements. */
export function glueElement(el: Element, words = MIN_LINE_WORDS): void {
  const gaps = gapsOf(el).slice(-(words - 1));
  // From the end, so the offsets of the gaps before stay right.
  for (const gap of gaps.reverse()) {
    for (let k = gap.length - 1; k >= 0; k--) {
      const { node, start, end } = gap[k]!;
      const next = k === 0 ? NBSP : '';
      if (node.data.slice(start, end) !== next) node.replaceData(start, end - start, next);
    }
  }
}

/** Every hint inside `root`: its card lines and its tooltip attributes. */
export function glueHints(root: Element, words = MIN_LINE_WORDS): void {
  for (const el of Array.from(root.querySelectorAll(BLOCKS))) {
    // A plain hint holding card lines is handled line by line.
    if (!el.querySelector(BLOCKS)) glueElement(el, words);
  }
  for (const el of Array.from(root.querySelectorAll('[data-tooltip]'))) {
    const tip = el.getAttribute('data-tooltip') ?? '';
    const glued = glueLastWords(tip, words);
    if (glued !== tip) el.setAttribute('data-tooltip', glued);
  }
}

@Directive({ selector: '[appNoOrphans]', standalone: true })
export class NoOrphansDirective implements OnInit, OnDestroy {
  private readonly host = inject(ElementRef<HTMLElement>).nativeElement as HTMLElement;
  private observer: MutationObserver | null = null;

  ngOnInit(): void {
    this.apply();
    // Text and tooltips change as the page renders: apply again (a pass that changes nothing ends it).
    this.observer = new MutationObserver(() => this.apply());
    this.observer.observe(this.host, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-tooltip'] });
  }

  ngOnDestroy(): void {
    this.observer?.disconnect();
  }

  private apply(): void {
    glueHints(this.host);
  }
}
