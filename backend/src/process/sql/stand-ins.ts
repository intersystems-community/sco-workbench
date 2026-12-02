/**
 * Stand-in values for designing a decision while its bound table is empty.
 *
 * Writing and parameterising SQL needs literal values, not rows: the generator
 * writes the record's uid and the earlier decisions' values into the SQL, and the
 * pipeline swaps them for markers. With no records, these stand-ins take their
 * place. They are distinctive on purpose: nothing in a real question looks like
 * them, so a stand-in can never be confused with a constant the user wrote.
 *
 * A preview on stand-ins checks the SQL (it prepares, runs, has the right shape,
 * binds its parameters) but shows no answer, and confirming one requires
 * accepting the NO_DATA flag.
 */

export const STAND_IN_PREFIX = 'WBEXAMPLE-';
/** Numeric stand-ins start here: far from thresholds, counts or days a question would mention. */
const NUMBER_BASE = 739100;

/** The record uid a no-data preview runs on. */
export function standInRecord(boundType: string): string {
  return `${STAND_IN_PREFIX}${boundType}`;
}

/** The example row of an earlier set, for a composed condition. */
export function standInRow(overNodeId: string): string {
  return `${STAND_IN_PREFIX}${overNodeId}-ROW`;
}

/** Is this preview record a stand-in (the bound table had no records)? */
export function isStandInRecord(uid: string): boolean {
  return uid.startsWith(STAND_IN_PREFIX);
}

/** The i-th stand-in for an earlier decision's value or output (`marker` names it). */
export function standInValue(marker: string, kind: 'number' | 'string', i: number): string {
  return kind === 'number' ? String(NUMBER_BASE + i) : `WBVALUE-${marker}`;
}
