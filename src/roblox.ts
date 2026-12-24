export interface RobloxSkill {
  name: string;
  description: string;
}

export interface ConsoleLine {
  level: string;
  text: string;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function clean(value: string): string {
  return decodeEntities(value).replace(/\s+/g, ' ').trim();
}

export function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1).trimEnd()}…`;
}

export function parseSkillCatalog(text: string): RobloxSkill[] {
  const skills: RobloxSkill[] = [];
  const blocks = text.matchAll(/<skill>([\s\S]*?)<\/skill>/gi);
  for (const block of blocks) {
    const inner = block[1] ?? '';
    const name = clean(inner.match(/<name>([\s\S]*?)<\/name>/i)?.[1] ?? '');
    if (!name) continue;
    const description = clean(
      (inner.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? '').replace(/^["']|["']$/g, ''),
    );
    skills.push({ name, description });
  }
  return skills;
}

export function compactSkills(skills: RobloxSkill[], maxDescription = 220): string {
  return skills
    .map((skill) =>
      skill.description
        ? `- \`${skill.name}\` — ${truncate(skill.description, maxDescription)}`
        : `- \`${skill.name}\``,
    )
    .join('\n');
}

/** Pick the closest skill from a natural-language query, or undefined when nothing matches. */
export function chooseSkill(skills: RobloxSkill[], query: string): string | undefined {
  const normalized = query.toLowerCase().trim().replace(/^rbx-/, '');
  if (!normalized) return undefined;
  const words = normalized.split(/[^a-z0-9]+/).filter((word) => word.length > 2);

  let best: { name: string; score: number } | undefined;
  for (const skill of skills) {
    const name = skill.name.toLowerCase();
    const short = name.replace(/^rbx-/, '');
    const description = skill.description.toLowerCase();
    let score = 0;

    if (short === normalized || name === normalized) score += 100;
    else if (short.includes(normalized) || normalized.includes(short)) score += 40;

    for (const word of words) {
      if (short.includes(word)) score += 8;
      if (description.includes(word)) score += 2;
    }

    if (score > 0 && (!best || score > best.score)) best = { name: skill.name, score };
  }
  return best?.name;
}

function stripAnsi(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u001b\[[0-9;]*m/g, '');
}

function consoleItem(item: unknown): ConsoleLine | undefined {
  if (typeof item === 'string') return { level: 'info', text: clean(item) };
  if (!item || typeof item !== 'object') return undefined;
  const record = item as Record<string, unknown>;
  const text = clean(
    String(record.message ?? record.text ?? record.line ?? record.output ?? ''),
  );
  if (!text) return undefined;
  const level = clean(
    String(record.messageType ?? record.message_type ?? record.type ?? record.level ?? 'info'),
  ).toLowerCase();
  return { level: level || 'info', text };
}

export function parseConsoleOutput(text: string): ConsoleLine[] {
  const raw = stripAnsi(text).trim();
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw) as unknown;
    const array = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object'
        ? ((parsed as Record<string, unknown>).lines ??
          (parsed as Record<string, unknown>).logs ??
          (parsed as Record<string, unknown>).messages)
        : undefined;
    if (Array.isArray(array)) {
      return array
        .map(consoleItem)
        .filter((line): line is ConsoleLine => Boolean(line));
    }
  } catch {
    // Plain text console output.
  }

  return raw
    .split(/\r?\n/)
    .map((line) => clean(line.replace(/^<\/?output>\s*$/i, '')))
    .filter(Boolean)
    .map((line) => {
      const match = line.match(/^\[?(error|warning|warn|info|debug|output)\]?[:\s]+(.*)$/i);
      return match
        ? { level: match[1]!.toLowerCase(), text: match[2] ?? line }
        : { level: 'info', text: line };
    });
}

export function isErrorLine(line: ConsoleLine): boolean {
  if (/^(error|err|fatal|exception)$/i.test(line.level)) return true;
  return /\b(error|exception|failed|failure|assertion|traceback|stack trace)\b/i.test(line.text);
}

export function isWarningLine(line: ConsoleLine): boolean {
  if (/^warn(?:ing)?$/i.test(line.level)) return true;
  return /\bwarn(?:ing)?\b/i.test(line.text);
}

export function stripInspectionSource(text: string): { text: string; hadSource: boolean } {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const properties = parsed.properties;
    if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
      const record = properties as Record<string, unknown>;
      if (typeof record.Source === 'string') {
        delete record.Source;
        return { text: JSON.stringify(parsed, null, 2), hadSource: true };
      }
    }
  } catch {
    // Plain text inspection output.
  }
  return { text, hadSource: false };
}

export function isScriptInspection(text: string): boolean {
  return (
    /\b(?:ClassName|Class)\s*[:=]\s*["']?(?:Script|LocalScript|ModuleScript)\b/i.test(text) ||
    /"className"\s*:\s*"(?:Script|LocalScript|ModuleScript)"/i.test(text)
  );
}
