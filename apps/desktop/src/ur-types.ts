export type UrPool = {
  code: string;
  name: string;
  count: number;
  locationId: string;
};
export type UrFilter = {
  country: string;
  mode: "home" | "speed";
  minimum: number;
  strict: boolean;
};
export type UrKey = {
  id: string;
  suffix: string;
  filter: UrFilter;
  occupied: boolean;
  needsInput: boolean;
  taskId?: string;
};
export type UrProgress = {
  attempts: number;
  rejected: number;
  slow: number;
  failed: number;
  status: string;
};
export type UrRemote = {
  count: number;
  fingerprint?: string;
  protocol?: string;
  country?: string;
};
export type UrQuota = {
  total: number;
  remaining: number;
  pending: number;
  used: number;
};
