import {
  DEFAULT_ROBLOX_MCP_PORT,
  TARGETS,
  VERSION,
  isTargetName,
  type PineappleConfig,
  type TargetName,
} from './config.js';
import {
  resultText,
  type Bridge,
  type StudioInstance,
  type TargetState,
  type TargetStatus,
} from './bridge.js';
import { errorMessage, type LogEntry } from './log.js';
import type { ActivityEvent } from './activity.js';

const RESET = '\x1b[0m';
const ANSI = /\x1b\[[0-9;]*m/g;

const color = (code: string, text: string): string => `\x1b[${code}m${text}${RESET}`;
const accent = (text: string): string =>
  process.env.NO_COLOR ? text : `\x1b[38;2;125;211;252m${text}${RESET}`;
const bold = (text: string): string => color('1', text);
const dim = (text: string): string => color('90', text);
const cyan = (text: string): string => color('36', text);
const green = (text: string): string => color('32', text);
const yellow = (text: string): string => color('33', text);
const red = (text: string): string => color('31', text);

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const strip = (text: string): string => text.replace(ANSI, '');

function padTo(text: string, target: number): string {
  const missing = target - [...strip(text)].length;
  return missing > 0 ? text + ' '.repeat(missing) : text;
}

function clip(text: string, max: number): string {
  if (max <= 0) return '';
  if ([...strip(text)].length <= max) return text;
  let out = '';
  let count = 0;
  let index = 0;
  while (index < text.length && count < max - 1) {
    if (text[index] === '\x1b') {
      const match = /^\x1b\[[0-9;]*m/.exec(text.slice(index));
      if (match) {
        out += match[0];
        index += match[0].length;
        continue;
      }
    }
    const point = text.codePointAt(index);
    if (point === undefined) break;
    const char = String.fromCodePoint(point);
    out += char;
    index += char.length;
    count += 1;
  }
  return `${out}…${RESET}`;
}

function wrap(text: string, max: number): string[] {
  if (max < 4) return [clip(text, Math.max(1, max))];
  const lines: string[] = [];
  for (const rawLine of text.split('\n')) {
    if (!rawLine) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of rawLine.split(/\s+/)) {
      if (!word) continue;
      const candidate = current ? `${current} ${word}` : word;
      if ([...strip(candidate)].length <= max) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        if ([...strip(word)].length > max) {
          lines.push(clip(word, max));
          current = '';
        } else {
          current = word;
        }
      }
    }
    if (current) lines.push(current);
  }
  return lines.length > 0 ? lines : [''];
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lightness - chroma / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [chroma, x, 0];
  else if (hue < 120) [r, g, b] = [x, chroma, 0];
  else if (hue < 180) [r, g, b] = [0, chroma, x];
  else if (hue < 240) [r, g, b] = [0, x, chroma];
  else if (hue < 300) [r, g, b] = [x, 0, chroma];
  else [r, g, b] = [chroma, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function rainbow(text: string, offset: number): string {
  return (
    [...text]
      .map((char, index) => {
        if (char === ' ') return char;
        const [r, g, b] = hslToRgb((offset + index * 17) % 360, 0.72, 0.66);
        return `\x1b[1;38;2;${r};${g};${b}m${char}`;
      })
      .join('') + RESET
  );
}

function studioName(studio: StudioInstance): string {
  const raw = String(studio.name ?? '(unnamed place)').trim();
  return raw.replace(/\s*\(placeId:\s*[^)]*\)\s*$/i, '').trim() || '(unnamed place)';
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

type Tone = 'plain' | 'info' | 'ok' | 'warn' | 'error' | 'dim';

interface ActivityItem {
  text: string;
  tone: Tone;
  stamp?: string;
}

function toneText(text: string, tone: Tone): string {
  switch (tone) {
    case 'info':
      return cyan(text);
    case 'ok':
      return green(text);
    case 'warn':
      return yellow(text);
    case 'error':
      return red(text);
    case 'dim':
      return dim(text);
    default:
      return text;
  }
}

export class Dashboard {
  private readonly bridge: Bridge;
  private readonly config: PineappleConfig;
  private readonly colored = !process.env.NO_COLOR;
  private readonly quitPromise: Promise<void>;

  private resolveQuit!: () => void;
  private activity: ActivityItem[] = [];
  private input = '';
  private cursor = 0;
  private history: string[] = [];
  private historyIndex = -1;
  private draft = '';
  private pending: string[] = [];
  private studios: StudioInstance[] = [];
  private ready = false;
  private busy = false;
  private closed = false;
  private paused = false;
  private setupHandler?: () => Promise<void>;
  private studioAnnounced = false;
  private refreshingStudios = false;
  private quitting = false;
  private hue = 0;
  private frame = 0;
  private lastCall = '';
  private lastCallTone: Tone = 'dim';
  private timer?: ReturnType<typeof setInterval>;
  private studioTimer?: ReturnType<typeof setInterval>;

  constructor(bridge: Bridge, config: PineappleConfig) {
    this.bridge = bridge;
    this.config = config;
    this.quitPromise = new Promise<void>((resolve) => {
      this.resolveQuit = resolve;
    });
  }

  setSetupHandler(handler: () => Promise<void>): void {
    this.setupHandler = handler;
  }

  /** A tool call from the agent or the prompt, shown in the feed as it runs. */
  pushActivity(event: ActivityEvent): void {
    if (this.closed) return;
    const stamp = event.time.toISOString().slice(11, 19);
    const where = event.target ? `${event.target} ` : '';
    if (event.kind === 'call-start') {
      this.activity.push({
        text: `${event.caller} → ${where}${event.tool}${event.args ? `  ${event.args}` : ''}`,
        tone: 'info',
        stamp,
      });
      this.lastCall = `${where}${event.tool} · running…`;
      this.lastCallTone = 'dim';
    } else {
      const timing = event.ms !== undefined ? ` ${event.ms}ms` : '';
      this.activity.push({
        text:
          `${event.caller} ← ${where}${event.tool} · ${event.ok ? 'ok' : 'failed'}${timing}` +
          `${event.error ? ` · ${event.error}` : ''}`,
        tone: event.ok ? 'ok' : 'error',
        stamp,
      });
      this.lastCall = `${where}${event.tool} · ${event.ok ? 'ok' : 'failed'}${timing}`;
      this.lastCallTone = event.ok ? 'ok' : 'error';
    }
    this.trimActivity();
    this.render();
  }

  pushLog(entry: LogEntry): void {
    if (this.closed) return;
    const tone: Tone =
      entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : entry.level === 'debug' ? 'dim' : 'plain';
    this.activity.push({
      text: entry.target ? `${entry.target} ${entry.message}` : entry.message,
      tone,
      stamp: entry.time.toISOString().slice(11, 19),
    });
    this.trimActivity();
    this.render();
  }

  async run(): Promise<number> {
    this.enter();
    this.timer = setInterval(this.tick, 90);
    this.studioTimer = setInterval(() => void this.refreshStudios(), 2500);

    this.push('starting bridge…', 'dim');
    try {
      await this.bridge.startAll();
    } catch (error) {
      this.push(errorMessage(error), 'error');
    }
    this.render();

    this.ready = true;
    if (!this.quitting) {
      this.push('Ready · type "help" for commands', 'dim');
      void this.refreshStudios();
      void this.flushPending();
    }
    this.render();

    await this.quitPromise;
    this.exit();
    await this.bridge.stopAll().catch(() => undefined);
    return 0;
  }

  private enter(): void {
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', this.onData);
    process.stdout.on('resize', this.render);
    process.once('SIGTERM', this.onSignal);
    process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l');
    this.render();
  }

  pause(): void {
    if (this.closed || this.paused) return;
    this.paused = true;
    if (this.timer) clearInterval(this.timer);
    if (this.studioTimer) clearInterval(this.studioTimer);
    this.timer = undefined;
    this.studioTimer = undefined;
    process.stdin.off('data', this.onData);
    process.stdout.off('resize', this.render);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(`${RESET}\x1b[?25h\x1b[?1049l`);
  }

  resume(): void {
    if (this.closed || !this.paused) return;
    this.paused = false;
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', this.onData);
    process.stdout.on('resize', this.render);
    process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l');
    this.timer = setInterval(this.tick, 90);
    this.studioTimer = setInterval(() => void this.refreshStudios(), 2500);
    this.render();
  }

  private exit(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.studioTimer) clearInterval(this.studioTimer);
    process.stdin.off('data', this.onData);
    process.stdout.off('resize', this.render);
    process.off('SIGTERM', this.onSignal);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(`${RESET}\x1b[?25h\x1b[?1049l`);
  }

  private onSignal = (): void => {
    this.requestQuit();
  };

  private target(name: TargetName): TargetStatus | undefined {
    return this.bridge.status().targets.find((status) => status.target === name);
  }

  private trimActivity(): void {
    if (this.activity.length > 400) this.activity.splice(0, this.activity.length - 400);
  }

  private push(text: string, tone: Tone = 'plain'): void {
    this.activity.push({ text, tone });
    this.trimActivity();
  }

  private pushLines(lines: string[], tone: Tone = 'plain'): void {
    for (const line of lines) this.push(line, tone);
  }

  private tick = (): void => {
    this.frame += 1;
    this.hue = (this.hue + 4) % 360;
    this.render();
  };

  private async refreshStudios(): Promise<void> {
    const roblox = this.target('roblox');
    if (!roblox || roblox.state !== 'connected' || this.busy || this.quitting) return;
    if (this.paused || this.closed) return;
    if (this.refreshingStudios) return;
    this.refreshingStudios = true;
    try {
      const studios = await this.bridge.listStudios(4000);
      this.studios = studios;
      if (studios.length > 0 && !this.studioAnnounced) {
        this.studioAnnounced = true;
        this.push(
          `Studio connected · ${studios.map((studio) => studioName(studio)).join(', ')}`,
          'ok',
        );
      }
    } catch {
      // Studio has not dialed in yet; keep the last known list.
    } finally {
      this.refreshingStudios = false;
    }
    this.render();
  }

  private requestQuit(): void {
    if (this.quitting) return;
    this.quitting = true;
    this.push('bye', 'dim');
    this.render();
    this.resolveQuit();
  }

  private async flushPending(): Promise<void> {
    const queued = this.pending.splice(0);
    for (const line of queued) {
      if (this.quitting) break;
      await this.execute(line);
    }
  }

  private render = (): void => {
    if (this.closed || this.paused) return;
    const columns = Math.max(24, Math.min(process.stdout.columns || 80, 160));
    const rows = Math.max(10, Math.min(process.stdout.rows || 24, 60));
    const content = Math.min(columns - 4, 96);
    const margin = Math.max(1, Math.floor((columns - content) / 2));
    const indent = ' '.repeat(margin);
    const current = this.bridge.status();

    const topSpacer = rows >= 20 ? [''] : [];
    const card = this.headerCard(content, indent, rows);
    const gap = rows >= 20 ? [''] : [];
    const activityLabel = `${indent}${clip(
      this.align(
        `${accent('▸')} ${bold('Activity')}`,
        dim(`${this.activity.length} event${this.activity.length === 1 ? '' : 's'}`),
        content,
      ),
      content,
    )}`;
    const composer = this.composer(content, indent);
    const hints =
      content < 60
        ? `${dim('enter')} run   ${dim('↑↓')}   ${dim('^C')} quit`
        : `${dim('enter')} run    ${dim('↑↓')} history    ${dim('^L')} clear    ${dim('^C')} quit`;
    const right =
      content < 60
        ? dim(`up ${formatDuration(current.uptimeMs)}`)
        : dim(`${current.totalTools} tools · up ${formatDuration(current.uptimeMs)}`);
    const footer = `${indent}${clip(this.align(hints, right, content), content)}`;

    const fixed = topSpacer.length + card.length + gap.length + 1 + composer.length + 1;
    const feedHeight = Math.max(1, rows - fixed);
    const feed = this.feedLines(content, indent);
    const visible = feed.slice(-feedHeight);
    while (visible.length < feedHeight) visible.unshift('');

    const lines: string[] = [
      ...topSpacer,
      ...card,
      ...gap,
      activityLabel,
      ...visible,
      ...composer,
      footer,
    ];
    while (lines.length > rows) {
      const feedStart = topSpacer.length + card.length + gap.length + 1;
      if (lines.length - 1 > feedStart) lines.splice(feedStart, 1);
      else break;
    }

    const composerTop = topSpacer.length + card.length + gap.length + 1 + visible.length;
    const cursorRow = composerTop + 1;
    const cursorColumn = Math.min(
      columns - 1,
      margin + 5 + [...this.input.slice(0, this.cursor)].length,
    );
    const frameText = `\x1b[H${lines.map((line) => `${line}\x1b[K`).join('\r\n')}\x1b[0J`;
    const cursor = `\x1b[${cursorRow + 1};${cursorColumn}H\x1b[?25h`;
    process.stdout.write(frameText + cursor);
  };

  private headerCard(content: number, indent: string, rows: number): string[] {
    const inner = content - 4;
    const border = (left: string, right: string): string =>
      `${indent}${dim(`${left}${'─'.repeat(Math.max(0, content - 2))}${right}`)}`;
    const line = (text: string): string =>
      `${indent}${dim('│')} ${padTo(clip(text, inner), inner)} ${dim('│')}`;

    const lines: string[] = [border('╭', '╮')];
    const wordmark = `${accent('◆')} ${this.colored ? rainbow('pineapple-mcp', this.hue) : bold('pineapple-mcp')}`;
    const version = content >= 48 ? dim(`v${VERSION}`) : '';
    lines.push(line(version ? this.align(wordmark, version, inner) : wordmark));
    if (content >= 36) lines.push(line(`  ${dim('MCP bridge for Roblox Studio')}`));
    if (rows >= 15) {
      if (rows >= 23) lines.push(line(''));
      for (const target of this.targetRows(inner)) lines.push(line(target));
      if (this.lastCall && rows >= 17) {
        lines.push(
          line(
            `${dim('last')}  ${toneText(this.lastCall, this.lastCallTone)}`,
          ),
        );
      }
      if (rows >= 23) lines.push(line(''));
      if (rows >= 19) lines.push(line(this.configSummary(inner)));
    }
    lines.push(border('╰', '╯'));
    return lines;
  }

  private configSummary(inner: number): string {
    const current = this.bridge.status();
    return clip(
      `${dim('config')}   ${current.configPath ?? dim('defaults')}   ` +
        `${dim('·')}   ${dim(`studio port ${DEFAULT_ROBLOX_MCP_PORT}`)}`,
      inner,
    );
  }

  private composer(content: number, indent: string): string[] {
    const inner = content - 4;
    const border = (left: string, right: string): string =>
      `${indent}${dim(`${left}${'─'.repeat(Math.max(0, content - 2))}${right}`)}`;
    const prompt = this.busy
      ? yellow(SPINNER[this.frame % SPINNER.length] ?? '⠋')
      : accent('❯');
    const placeholder = this.ready ? 'type a command or "help"' : 'starting bridge…';
    const text = this.input || dim(placeholder);
    return [
      border('╭', '╮'),
      `${indent}${dim('│')} ${padTo(clip(`${prompt} ${text}`, inner), inner)} ${dim('│')}`,
      border('╰', '╯'),
    ];
  }

  private feedLines(content: number, indent: string): string[] {
    const lines: string[] = [];
    for (const item of this.activity) {
      const marker = item.stamp ? `${dim(item.stamp)}  ` : `${dim(this.markerFor(item.tone))} `;
      const markerWidth = [...strip(marker)].length;
      const body = toneText(item.text, item.tone);
      const available = Math.max(8, content - markerWidth);
      const wrapped = item.stamp ? [clip(body, available)] : wrap(body, available);
      wrapped.forEach((line, index) => {
        lines.push(`${indent}${index === 0 ? marker : ' '.repeat(markerWidth)}${line}`);
      });
    }
    return lines;
  }

  private markerFor(tone: Tone): string {
    switch (tone) {
      case 'ok':
        return '✓';
      case 'warn':
        return '▲';
      case 'error':
        return '✗';
      case 'info':
        return '›';
      default:
        return '·';
    }
  }

  private align(left: string, right: string, inner: number): string {
    const gap = Math.max(1, inner - [...strip(left)].length - [...strip(right)].length);
    return `${left}${' '.repeat(gap)}${right}`;
  }

  private targetRows(inner: number): string[] {
    const rows: string[] = [];
    for (const status of this.bridge.status().targets) {
      const glyph = this.glyph(status.state);
      const name = status.target.padEnd(8);
      const state = padTo(this.stateLabel(status.state), 11);
      const tools = `${String(status.toolCount).padStart(2)} tools`;
      const calls = status.calls > 0
        ? `   ${dim(`${status.calls} calls${status.failures > 0 ? ` · ${status.failures} failed` : ''}`)}`
        : '';
      rows.push(clip(`${glyph} ${name}${state}${tools}${calls}`, inner));

      if (status.target === 'roblox' && status.state === 'connected') {
        if (this.studios.length === 0) {
          rows.push(clip(`  ${dim('waiting for a Studio instance to connect…')}`, inner));
        } else {
          for (const studio of this.studios.slice(0, 2)) {
            rows.push(
              clip(
                `  ${dim('↳')} ${bold(studioName(studio))} ` +
                  `${dim(
                    `[${String(studio.mode ?? 'edit')}] · place ${String(studio.placeId ?? '?')} · ` +
                      `${studio.id.slice(0, 8)}`,
                  )}`,
                inner,
              ),
            );
          }
          if (this.studios.length > 2) {
            rows.push(clip(`  ${dim(`+${this.studios.length - 2} more Studio instances`)}`, inner));
          }
        }
      } else if (status.target === 'roblox' && status.lastError) {
        rows.push(clip(`  ${red(status.lastError)}`, inner));
      } else if (status.target === 'blender') {
        rows.push(clip(`  ${dim(status.note ?? 'planned — not in this build')}`, inner));
      }
    }
    return rows;
  }

  private glyph(state: TargetState): string {
    switch (state) {
      case 'connected':
        return green('●');
      case 'starting':
        return yellow('◐');
      case 'error':
        return red('●');
      default:
        return dim('○');
    }
  }

  private stateLabel(state: TargetState): string {
    switch (state) {
      case 'connected':
        return green('connected');
      case 'starting':
        return yellow('starting');
      case 'error':
        return red('error');
      case 'disabled':
        return dim('disabled');
      default:
        return dim('idle');
    }
  }

  private onData = (chunk: string): void => {
    let index = 0;
    while (index < chunk.length) {
      if (chunk[index] === '\x1b') {
        const match = /^\x1b\[[0-9;?]*[A-Za-z~]/.exec(chunk.slice(index));
        if (match) {
          this.handleKey(match[0]);
          index += match[0].length;
          continue;
        }
        index += 1;
        continue;
      }
      const point = chunk.codePointAt(index);
      if (point === undefined) break;
      const char = String.fromCodePoint(point);
      this.handleKey(char);
      index += char.length;
    }
  };

  private handleKey(key: string): void {
    switch (key) {
      case '\x03':
        this.requestQuit();
        return;
      case '\x04':
        if (this.input.length === 0) this.requestQuit();
        return;
      case '\x0c':
        this.activity = [];
        this.render();
        return;
      case '\x15':
        this.input = '';
        this.cursor = 0;
        this.render();
        return;
      case '\r':
      case '\n':
        this.submit();
        return;
      case '\x7f':
      case '\b':
        this.backspace();
        return;
      case '\x1b[A':
        this.historyUp();
        return;
      case '\x1b[B':
        this.historyDown();
        return;
      case '\x1b[C':
        this.moveRight();
        return;
      case '\x1b[D':
        this.moveLeft();
        return;
      case '\x1b[H':
      case '\x1b[1~':
        this.cursor = 0;
        this.render();
        return;
      case '\x1b[F':
      case '\x1b[4~':
        this.cursor = this.input.length;
        this.render();
        return;
      case '\x1b[3~':
        this.deleteForward();
        return;
      default:
        break;
    }
    if (key.startsWith('\x1b')) return;
    if (key >= ' ' && key !== '\x7f') {
      this.input = this.input.slice(0, this.cursor) + key + this.input.slice(this.cursor);
      this.cursor += key.length;
      this.render();
    }
  }

  private moveLeft(): void {
    if (this.cursor === 0) return;
    const before = [...this.input.slice(0, this.cursor)];
    before.pop();
    this.cursor = before.join('').length;
    this.render();
  }

  private moveRight(): void {
    if (this.cursor >= this.input.length) return;
    const next = [...this.input.slice(this.cursor)][0];
    this.cursor += next?.length ?? 0;
    this.render();
  }

  private backspace(): void {
    if (this.cursor === 0) return;
    const before = [...this.input.slice(0, this.cursor)];
    before.pop();
    const head = before.join('');
    this.input = head + this.input.slice(this.cursor);
    this.cursor = head.length;
    this.render();
  }

  private deleteForward(): void {
    if (this.cursor >= this.input.length) return;
    const rest = [...this.input.slice(this.cursor)];
    rest.shift();
    this.input = this.input.slice(0, this.cursor) + rest.join('');
    this.render();
  }

  private historyUp(): void {
    if (this.history.length === 0) return;
    if (this.historyIndex === -1) {
      this.draft = this.input;
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex -= 1;
    }
    this.input = this.history[this.historyIndex] ?? '';
    this.cursor = this.input.length;
    this.render();
  }

  private historyDown(): void {
    if (this.historyIndex === -1) return;
    this.historyIndex += 1;
    if (this.historyIndex >= this.history.length) {
      this.historyIndex = -1;
      this.input = this.draft;
    } else {
      this.input = this.history[this.historyIndex] ?? '';
    }
    this.cursor = this.input.length;
    this.render();
  }

  private submit(): void {
    const line = this.input;
    this.input = '';
    this.cursor = 0;
    this.historyIndex = -1;
    const trimmed = line.trim();
    if (trimmed) {
      if (this.history[this.history.length - 1] !== trimmed) this.history.push(trimmed);
      if (this.history.length > 200) this.history.shift();
    }
    if (!trimmed) {
      this.render();
      return;
    }
    if (!this.ready) {
      this.pending.push(trimmed);
      this.push(`queued "${trimmed}" until the bridge is ready`, 'dim');
    } else {
      void this.execute(trimmed);
    }
    this.render();
  }

  private async execute(line: string): Promise<void> {
    if (this.busy) {
      this.pending.push(line);
      return;
    }
    const trimmed = line.trim();
    if (!trimmed) return;
    const [command = '', ...rest] = trimmed.split(/\s+/);
    this.busy = true;
    this.render();
    try {
      switch (command.toLowerCase()) {
        case 'help':
          this.pushLines([
            'Tool calls from your agent appear in this feed as they run.',
            'help — this list',
            'status — uptime, targets and Studio',
            'studios — connected Studio instances',
            'tools [target] — bridged tool names',
            'call <target> <tool> [json] — run one tool',
            'restart <target> — stop and start a backend',
            'enable|disable <target> — toggle a backend',
            'setup — plant MCP config in a project for an agent',
            'clear — clear the activity feed',
            'quit | q — exit',
          ]);
          break;

        case 'status': {
          const status = this.bridge.status();
          this.push(
            `uptime ${formatDuration(status.uptimeMs)} · ${status.totalTools} tools · ${
              status.configPath ?? 'default config'
            }`,
            'info',
          );
          for (const target of status.targets) {
            const latency = target.avgLatencyMs !== undefined ? ` · avg ${target.avgLatencyMs}ms` : '';
            this.push(
              `${target.target}: ${strip(this.stateLabel(target.state))} · ${target.toolCount} tools · ` +
                `${target.calls} calls · ${target.failures} failed${latency}`,
              target.state === 'error' ? 'error' : 'plain',
            );
          }
          if (this.studios.length > 0) {
            for (const studio of this.studios) {
              this.push(
                `studio ${studioName(studio)} [${String(studio.mode ?? '?')}] ` +
                  `· place ${String(studio.placeId ?? '?')} · ${studio.id.slice(0, 8)}`,
                'dim',
              );
            }
          } else if (this.config.targets.roblox.enabled) {
            this.push('studio: none connected yet', 'dim');
          }
          break;
        }

        case 'studios': {
          const studios = await this.bridge.listStudios(8000);
          this.studios = studios;
          if (studios.length === 0) {
            this.push('No Studio instances connected.', 'warn');
          } else {
            for (const studio of studios) {
              this.push(
                `${studioName(studio)} [${String(studio.mode ?? '?')}] ` +
                  `· place ${String(studio.placeId ?? '?')} · ${studio.id.slice(0, 8)}`,
                'ok',
              );
            }
          }
          break;
        }

        case 'tools': {
          const requested = rest[0];
          if (requested && !isTargetName(requested)) {
            this.push(`unknown target "${requested}" — use roblox or blender`, 'error');
            break;
          }
          const tools = this.bridge
            .exposedTools()
            .filter((tool) => !requested || tool.target === requested);
          if (tools.length === 0) {
            this.push('No tools available — is the target connected?', 'warn');
            break;
          }
          for (const name of TARGETS) {
            const group = tools.filter((tool) => tool.target === name);
            if (group.length === 0) continue;
            this.push(`${name} · ${group.length} tools`, 'info');
            this.push(group.map((tool) => tool.name).join(' · '));
          }
          break;
        }

        case 'call': {
          const [target, tool, ...jsonParts] = rest;
          if (!target || !tool) {
            this.push('usage: call <target> <tool> [json]', 'warn');
            break;
          }
          if (!isTargetName(target)) {
            this.push(`unknown target "${target}"`, 'error');
            break;
          }
          const args = jsonParts.length > 0
            ? (JSON.parse(jsonParts.join(' ')) as Record<string, unknown>)
            : {};
          const outcome = await this.bridge.call(target, tool, args);
          const text = resultText(outcome.result);
          if (text) {
            const lines = text.split('\n');
            this.pushLines(lines.slice(0, 80));
            if (lines.length > 80) this.push(`… ${lines.length - 80} more lines`, 'dim');
          } else {
            this.push('(empty result)', 'dim');
          }
          break;
        }

        case 'restart': {
          const target = rest[0];
          if (!target || !isTargetName(target)) {
            this.push('usage: restart <target>', 'warn');
            break;
          }
          this.push(`restarting ${target}…`, 'dim');
          await this.bridge.stop(target);
          await this.bridge.start(target);
          this.push(`${target} restarted`, 'ok');
          break;
        }

        case 'enable':
        case 'disable': {
          const target = rest[0];
          if (!target || !isTargetName(target)) {
            this.push(`usage: ${command.toLowerCase()} <target>`, 'warn');
            break;
          }
          const enabling = command.toLowerCase() === 'enable';
          this.config.targets[target].enabled = enabling;
          if (enabling) await this.bridge.start(target);
          else await this.bridge.stop(target);
          this.push(`${target} ${enabling ? 'enabled' : 'disabled'}`, 'ok');
          break;
        }

        case 'setup':
          if (!this.setupHandler) {
            this.push('setup is not available in this context', 'warn');
            break;
          }
          this.push('opening setup — the dashboard returns when it finishes', 'dim');
          await this.setupHandler();
          this.push('setup finished', 'dim');
          break;

        case 'clear':
          this.activity = [];
          break;

        case 'quit':
        case 'exit':
        case 'q':
          this.requestQuit();
          break;

        default:
          this.push(`unknown command "${command}" — type help`, 'error');
      }
    } catch (error) {
      this.push(errorMessage(error), 'error');
    } finally {
      this.busy = false;
      this.render();
      if (!this.quitting && this.pending.length > 0) {
        const next = this.pending.shift();
        if (next) void this.execute(next);
      }
    }
  }
}
