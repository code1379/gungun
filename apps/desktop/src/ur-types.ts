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
  taskId?: string;
};
export type UrProgress = {
  attempts: number;
  rejected: number;
  slow: number;
  failed: number;
  status: string;
};
