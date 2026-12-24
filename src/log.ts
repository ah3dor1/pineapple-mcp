import type { LogLevel } from './config.js';

export interface LogEntry {
  level: LogLevel;
  message: string;
  target?: string;
  time: Date;
}

export type LogSink = (entry: LogEntry) => void;

const ORDER: LogLevel[] = ['debug', 'info', 'warn', 'error'];

const COLORS: Record<LogLevel, string> = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
};

export function formatLog(entry: LogEntry, color = false): string {
  const time = entry.time.toISOString().slice(11, 19);
  const level = entry.level.toUpperCase().padEnd(5);
  const target = entry.target ? ` ${entry.target}` : '';
  const head = `${time} ${level}${target}`;
  return color ? `${COLORS[entry.level]}${head}\x1b[0m ${entry.message}` : `${head} ${entry.message}`;
}

class Logger {
  private level: LogLevel = 'info';
  private sinks = new Set<LogSink>();

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  getLevel(): LogLevel {
    return this.level;
  }

  subscribe(sink: LogSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  log(level: LogLevel, message: string, target?: string): void {
    if (ORDER.indexOf(level) < ORDER.indexOf(this.level)) return;
    const entry: LogEntry = { level, message, target, time: new Date() };
    for (const sink of this.sinks) {
      try {
        sink(entry);
      } catch {
        // A broken sink must never take down the bridge.
      }
    }
  }

  debug(message: string, target?: string): void {
    this.log('debug', message, target);
  }

  info(message: string, target?: string): void {
    this.log('info', message, target);
  }

  warn(message: string, target?: string): void {
    this.log('warn', message, target);
  }

  error(message: string, target?: string): void {
    this.log('error', message, target);
  }
}

export const log = new Logger();

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
