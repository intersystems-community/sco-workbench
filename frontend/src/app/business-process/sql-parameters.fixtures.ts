import type { NodeParameter } from '../services/process.models';

/** The parameters node 4 of a SupplyShipment process may use, as the backend lists them (tests). */
export function sampleParameters(): NodeParameter[] {
  return [
    { marker: 'impacted_uid', source: 'impacted', type: 'text', meaning: "the impacted SupplyShipment's uid", how: "The uid of the issue's impacted SupplyShipment." },
    {
      marker: 'impacted_committedTimeOfArrival',
      source: 'impacted',
      type: 'timestamp',
      irisType: '%Library.TimeStamp',
      meaning: "the impacted SupplyShipment's committedTimeOfArrival",
      how: "Read from the issue's impacted SupplyShipment when the run starts.",
      sql: 'SELECT committedTimeOfArrival FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid',
    },
    { marker: 'run_now', source: 'run', type: 'timestamp', meaning: 'the reference time (the time of the run)', how: "SCO's time when the analysis runs." },
    { marker: 'issue_severity', source: 'issue', type: 'whole number', meaning: "the issue's severity", how: 'Read from the issue being analysed when the run starts.' },
    {
      marker: 'node_n2',
      source: 'node',
      nodeId: 'n2',
      type: 'text (a branch value)',
      meaning: "n2's result",
      how: "n2's answer, worked out earlier in the same run by its SQL.",
      sql: 'SELECT status AS answer FROM SC_Data.SupplyShipment WHERE uid = :impacted_uid',
    },
    { marker: 'node_n3', source: 'node', nodeId: 'n3', type: 'not known yet', meaning: "n3's result", how: "n3's answer, once n3 has tested SQL.", unavailable: 'n3 has no tested SQL yet: test it first.' },
  ];
}
