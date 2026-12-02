import { formatSql, tokenizeSql } from './sql-format';

const DERIVED =
  "SELECT CASE WHEN EXISTS (SELECT s.uid, s.estimatedTimeOfArrival, s.supplierId, s.carrierId FROM SC_Data.SupplyShipment s WHERE CAST(s.estimatedTimeOfArrival AS DATE) = CAST(:run_now AS DATE) AND s.actualTimeOfArrival IS NULL AND s.uid <> :impacted_uid) THEN 1 ELSE 0 END AS answer";

describe('formatSql', () => {
  it('lays out a derived answer: clauses on their own lines, the subquery indented, AND at clause level', () => {
    expect(formatSql(DERIVED)).toBe(
      [
        'SELECT CASE WHEN EXISTS (',
        '  SELECT',
        '    s.uid,',
        '    s.estimatedTimeOfArrival,',
        '    s.supplierId,',
        '    s.carrierId',
        '  FROM SC_Data.SupplyShipment s',
        '  WHERE CAST(s.estimatedTimeOfArrival AS DATE) = CAST(:run_now AS DATE)',
        '    AND s.actualTimeOfArrival IS NULL',
        '    AND s.uid <> :impacted_uid',
        ') THEN 1 ELSE 0 END AS answer',
      ].join('\n'),
    );
  });

  it('only changes whitespace: strings, SCO % operators, markers and comments are kept', () => {
    const sql = "select TOP 5 uid, %EXACT(status) AS st from SC_Data.Issue where name %STARTSWITH 'Late  ''Q'' ' and x between 1 and 3 -- keep me\n order by uid";
    const out = formatSql(sql);
    expect(out.replace(/\s+/g, '')).toBe(sql.replace(/\s+/g, ''));
    expect(out).toContain("%EXACT(status)");
    expect(out).toContain("name %STARTSWITH 'Late  ''Q'' '");
    // BETWEEN's AND stays on its line; the comment ends its line.
    expect(out).toContain('and x between 1 and 3 -- keep me\norder by uid');
  });

  it('joins and a short select list stay readable', () => {
    expect(formatSql('SELECT a.uid, b.name FROM SC_Data.A a LEFT OUTER JOIN SC_Data.B b ON b.uid = a.bId WHERE a.x = 1 OR a.y = 2')).toBe(
      ['SELECT a.uid, b.name', 'FROM SC_Data.A a', 'LEFT OUTER JOIN SC_Data.B b ON b.uid = a.bId', 'WHERE a.x = 1', '  OR a.y = 2'].join('\n'),
    );
  });

  it('an empty statement formats to nothing', () => {
    expect(formatSql('   ')).toBe('');
  });
});

describe('tokenizeSql', () => {
  it('tells keywords, functions, markers, strings and numbers apart', () => {
    const kinds = tokenizeSql("SELECT COUNT(*) AS answer WHERE x = :node_n3 AND y = 'a' AND z > 10 AND %EXACT(s) = LEFT(t, 2)")
      .filter((t) => t.kind !== 'space')
      .map((t) => `${t.kind}:${t.text}`);
    expect(kinds).toEqual(expect.arrayContaining(['keyword:SELECT', 'function:COUNT', 'marker::node_n3', "string:'a'", 'number:10', 'function:%EXACT', 'function:LEFT', 'keyword:AND']));
  });
});
