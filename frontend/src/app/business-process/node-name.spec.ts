import { nodeName, withNodeNames, displaySqlMarkers, storedSqlMarkers, displayMarker } from './node-name';

describe('node names on the page', () => {
  it('names a node "Node 3"; anything else stays as it is', () => {
    expect(nodeName('n3')).toBe('Node 3');
    expect(nodeName('n12')).toBe('Node 12');
    for (const x of ['n0', 'nX', 'load', '', 'finalise']) expect(nodeName(x)).toBe(x);
    expect(nodeName(null)).toBe('');
  });

  it('names the node ids in a message, capitalised only where a sentence starts', () => {
    expect(withNodeNames("n3's frozen SQL no longer prepares in SCO.")).toBe("Node 3's frozen SQL no longer prepares in SCO.");
    expect(withNodeNames('2 decision nodes need their SQL generated and tested: n2, n5.')).toBe('2 decision nodes need their SQL generated and tested: node 2, node 5.');
    expect(withNodeNames('Done. n4 is next.')).toBe('Done. Node 4 is next.');
    expect(withNodeNames('Waiting for your decision on n3 · Approve?')).toBe('Waiting for your decision on node 3 · Approve?');
  });

  it('leaves words that only look like ids alone', () => {
    expect(withNodeNames('return n, then n2x and an1')).toBe('return n, then n2x and an1');
    expect(withNodeNames(null)).toBe('');
  });
});

describe('node parameters in SQL, as people read them', () => {
  it('shows :node_n4 as :node_4 and :out_n8_x as :out_node_8_x; anything else as it is', () => {
    const stored = "SELECT CASE WHEN :node_n4 > 3 AND uid = :out_n8_mostOverdueShipmentUid AND x = :impacted_uid AND y = ':node_n9' THEN 1 END";
    expect(displaySqlMarkers(stored)).toBe("SELECT CASE WHEN :node_4 > 3 AND uid = :out_node_8_mostOverdueShipmentUid AND x = :impacted_uid AND y = ':node_9' THEN 1 END");
    expect(displayMarker('node_n12')).toBe('node_12');
    expect(displayMarker('out_n8_total')).toBe('out_node_8_total');
    expect(displayMarker('impacted_uid')).toBe('impacted_uid');
  });

  it('maps an edited text back to the names SCO runs, and a round trip changes nothing', () => {
    const stored = 'SELECT :node_n4 + :node_n10 FROM t WHERE u = :out_n8_uid AND v = :run_now';
    expect(storedSqlMarkers(displaySqlMarkers(stored))).toBe(stored);
    expect(storedSqlMarkers('SELECT :node_4, :out_node_8_uid')).toBe('SELECT :node_n4, :out_n8_uid');
    // Already stored names stay as they are.
    expect(storedSqlMarkers(stored)).toBe(stored);
  });
});
