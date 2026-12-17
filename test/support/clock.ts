import type { MemoryClock } from "../../src/index.js";

export class FakeClock implements MemoryClock {
  private currentMs: number;

  constructor(initial: string | number = "2026-12-13T09:00:00.000Z") {
    this.currentMs = typeof initial === "number" ? initial : Date.parse(initial);
    if (!Number.isFinite(this.currentMs)) throw new Error("Invalid fake clock initial time");
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  iso(): string {
    return this.now().toISOString();
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms)) throw new Error("Invalid clock advance");
    this.currentMs += ms;
  }

  advanceDays(days: number): void {
    this.advance(days * 24 * 60 * 60 * 1000);
  }

  set(iso: string): void {
    const next = Date.parse(iso);
    if (!Number.isFinite(next)) throw new Error("Invalid fake clock time");
    this.currentMs = next;
  }
}

export function createFakeClock(initial?: string | number): FakeClock {
  return new FakeClock(initial);
}
