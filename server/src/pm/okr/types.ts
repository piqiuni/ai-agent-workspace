export type MetricKind = "count" | "percent" | "decreasing" | "boolean" | "milestone" | "manual";
export type MetricValue = number | boolean | null;
export interface MetricInput {
  kind: MetricKind;
  baseline: MetricValue;
  target: MetricValue;
  current: MetricValue;
  unit?: string;
  currentUnit?: string;
}
export interface Measurement {
  state: "unmeasured" | "measured" | "invalid";
  ratio: number | null;
  percentage: number | null;
  diagnostics: string[];
}
export interface OkrIdentity {
  projectId: string;
  cycle: string;
  krId: string;
}
export interface OkrEvidence extends OkrIdentity {
  eventId: string;
  timestamp: string;
  source: string;
  action: "measurement" | "correction" | "revoke";
  value?: MetricValue;
  unit?: string;
  supersedes?: string;
  note?: string;
}
export interface OkrKeyResult extends OkrIdentity, MetricInput {
  objectiveId: string;
  title: string;
  source: string | null;
  reference: string;
  dependsOn: string[];
  measurement: Measurement;
  evidence: OkrEvidence[];
  diagnostics: string[];
}
export interface OkrObjective {
  id: string;
  title: string;
  keyResults: OkrKeyResult[];
}
export interface OkrDocument {
  projectId: string;
  path: string;
  cycle: string;
  digest: string;
  domain: string | null;
  archived: boolean;
  objectives: OkrObjective[];
  diagnostics: string[];
}
