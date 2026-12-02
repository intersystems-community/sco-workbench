/**
 * How the page names a node: "Node 3". The id stays "n3" in the definition, the API and
 * the assistant's tool calls; only what people read changes.
 */
import { Pipe, type PipeTransform } from '@angular/core';

const NODE_ID = /\bn([1-9][0-9]*)\b/g;

/** "n3" → "Node 3"; anything that is not a node id is returned as it is. */
export function nodeName(id: string | null | undefined): string {
  const m = /^n([1-9][0-9]*)$/.exec(id ?? '');
  return m ? `Node ${m[1]}` : (id ?? '');
}

/** "n3" → "node 3", for the middle of a sentence. */
export function nodeRef(id: string | null | undefined): string {
  const name = nodeName(id);
  return name.startsWith('Node ') ? `node ${name.slice(5)}` : name;
}

/**
 * Node ids inside a message (the backend writes them as n3) → "node 3", or "Node 3" at the
 * start of a sentence: "n3's SQL no longer prepares" → "Node 3's SQL no longer prepares".
 */
export function withNodeNames(text: string | null | undefined): string {
  if (!text) return text ?? '';
  return text.replace(NODE_ID, (_m, n: string, offset: number) => {
    const before = text.slice(0, offset);
    // A sentence starts at the beginning, or after . ! ?
    return before.trim() === '' || /[.!?]\s*$/.test(before) ? `Node ${n}` : `node ${n}`;
  });
}

/**
 * Node parameters in SQL as people read them: `:node_n4` → `:node_4`, `:out_n8_x` →
 * `:out_node_8_x`. Display only — the stored SQL (what SCO runs) keeps the internal names;
 * `storedSqlMarkers` maps an edited text back.
 */
export function displaySqlMarkers(sql: string): string {
  return (sql ?? '').replace(/:node_n([1-9][0-9]*)\b/g, ':node_$1').replace(/:out_n([1-9][0-9]*)_/g, ':out_node_$1_');
}

/** Back to the internal names: `:node_4` → `:node_n4`, `:out_node_8_x` → `:out_n8_x`. */
export function storedSqlMarkers(sql: string): string {
  return (sql ?? '').replace(/:node_([1-9][0-9]*)\b/g, ':node_n$1').replace(/:out_node_([1-9][0-9]*)_/g, ':out_n$1_');
}

/** A parameter's name as shown ("node_n4" → "node_4"), without its colon. */
export function displayMarker(marker: string): string {
  return displaySqlMarkers(`:${marker}`).slice(1);
}

/** `{{ 'n3' | nodeName }}` → "Node 3". */
@Pipe({ name: 'nodeName', standalone: true })
export class NodeNamePipe implements PipeTransform {
  transform(id: string | null | undefined): string {
    return nodeName(id);
  }
}

/** `{{ message | withNodeNames }}`: the node ids in a message, named as the page names them. */
@Pipe({ name: 'withNodeNames', standalone: true })
export class WithNodeNamesPipe implements PipeTransform {
  transform(text: string | null | undefined): string {
    return withNodeNames(text);
  }
}
