// Store labels only. Never collect URLs, request bodies, keys, or core output.
export type EgressEvent = {
  feature: string;
  route: string;
  result: string;
  at: number;
  ms: number;
};
export type RecordEgress = (
  feature: string,
  route: string,
  started: number,
  result: string,
) => void;
export class EgressHistory {
  readonly events: EgressEvent[] = [];
  constructor(private notify: () => void) {}
  record: RecordEgress = (feature, route, started, result) => {
    const at = Date.now();
    this.events.unshift({
      feature,
      route,
      result,
      at,
      ms: Math.max(0, at - started),
    });
    if (this.events.length > 100) this.events.pop();
    this.notify();
  };
}
