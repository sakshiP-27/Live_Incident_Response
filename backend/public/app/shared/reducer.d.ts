/* eslint-disable @typescript-eslint/no-explicit-any */
export interface IncidentEvent {
  seq: number;
  ts: number;
  type: string;
  actor: string | null;
  data: any;
  prevHash?: string;
  hash?: string;
}
export function emptyState(): any;
export function reduce(state: any, ev: IncidentEvent): any;
export function replay(events: IncidentEvent[], untilTs?: number): any;
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number;
export function briefing(state: any, now: number): any;
