/**
 * Live activity: who called the bridge, what tool it ran, and how the run ended.
 * The lines go to the terminal the bridge was started in, as they happen. Nothing is
 * written to disk, so a session can be followed without hunting for a log file.
 */

export interface ActivityEvent {
  kind: 'call-start' | 'call-end';
  time: Date;
  caller: string;
  target?: string;
  tool: string;
  args?: string;
  ms?: number;
  ok?: boolean;
  note?: string;
  error?: string;
}

export type ActivitySink = (event: ActivityEvent) => void;

/** Argument names that look like credentials are never printed. */
const SECRET_KEY = /(key|token|secret|password|passwd|authorization|cookie|credential)/i;
const MAX_VALUE = 120;

let caller = 'you';
const sinks = new Set<ActivitySink>();

/** The label shown for whoever starts the calls: "agent", "you", "cli". */
export function setActivityCaller(name: string): void {
  caller = name;
}

export function onActivity(sink: ActivitySink): () => void {
  sinks.add(sink);
  return () => sinks.delete(sink);
}

export function emitActivity(event: Omit<ActivityEvent, 'time' | 'caller'>): void {
  const full: ActivityEvent = { ...event, time: new Date(), caller };
  for (const sink of sinks) {
    try {
      sink(full);
    } catch {
      // Showing activity is a courtesy; it must never break a tool call.
    }
  }
}

function clip(value: string, max = MAX_VALUE): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Tool arguments as one short line: secrets masked, long values clipped. */
export function summarizeArgs(args: Record<string, unknown> | undefined): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args ?? {})) {
    if (value === undefined) continue;
    if (SECRET_KEY.test(key)) {
      parts.push(`${key}=***`);
    } else if (typeof value === 'string') {
      parts.push(`${key}=${clip(value)}`);
    } else if (Array.isArray(value)) {
      parts.push(
        value.length === 0 ? `${key}=[]` : `${key}=[${value.length}] ${clip(JSON.stringify(value), 80)}`,
      );
    } else if (value && typeof value === 'object') {
      parts.push(`${key}={${Object.keys(value as Record<string, unknown>).join(',')}}`);
    } else {
      parts.push(`${key}=${String(value)}`);
    }
  }
  return parts.join('  ');
}
