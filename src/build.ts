/**
 * Feature-scale building: turn a declarative parts list into one bounded, non-yielding
 * Luau snippet that creates the feature and reports measured bounds back in the same call.
 *
 * The point is that a weak model cannot separate "build" from "check": the check is the
 * return value. Camera framing for the follow-up close-up lives here too, so the model
 * never has to guess camera_position / look_at_position.
 */

export type PartShape = 'Block' | 'Cylinder' | 'Ball' | 'Wedge';

export type AttachSide = 'top' | 'bottom' | 'left' | 'right' | 'front' | 'back' | 'center';
export type AttachAlign = 'start' | 'center' | 'end';

/**
 * Placement by relationship instead of arithmetic. A door does not need a hand-computed
 * position: it is attached to the front of its wall. The solver turns that into a world
 * position, so adjacent faces land flush and nothing floats or clips.
 */
export interface BuildAttach {
  to: string;
  side: AttachSide;
  align?: AttachAlign;
  /** Studs between the two faces. 0 (default) seats them flush. */
  gap?: number;
  /** Extra offset in the anchor's local axes, applied last. */
  offset?: [number, number, number];
}

export interface BuildPartSpec {
  name: string;
  size: [number, number, number];
  position: [number, number, number];
  attach?: BuildAttach;
  /** Placed by the attach solver, so its offset is exact and not held to the build grid. */
  snapped?: boolean;
  rotation?: [number, number, number];
  color?: string | [number, number, number];
  material?: string;
  shape?: PartShape;
  transparency?: number;
  reflectance?: number;
  castShadow?: boolean;
  canCollide?: boolean;
}

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

/**
 * How many parts one Luau snippet places. Larger lists are split across several snippets
 * inside the same tool call, so a feature is never truncated and the caller never sees a cap.
 */
export const PARTS_PER_CALL = 60;

/**
 * Luau that measures how finished a feature looks, not just how correct its numbers are.
 * Part count alone misses the real failure: a correct mass with one material, one colour and
 * no thin trim pieces is a blockout, and that verdict has to arrive with the build itself.
 */
const DETAIL_HELPER = `  local EPS = 0.008
  local QUIRK_CAP = 400

  local function colorKey(color)
    return string.format("%d,%d,%d",
      math.floor(color.R * 32 + 0.5), math.floor(color.G * 32 + 0.5), math.floor(color.B * 32 + 0.5))
  end

  local function shapeOf(part)
    if part:IsA("Part") then
      local ok, name = pcall(function() return part.Shape.Name end)
      if ok and name then return name end
    end
    return part.ClassName
  end

  local function partBox(part)
    local cf, size = part.CFrame, part.Size
    local lo = Vector3.new(math.huge, math.huge, math.huge)
    local hi = Vector3.new(-math.huge, -math.huge, -math.huge)
    for _, sx in ipairs({ -0.5, 0.5 }) do
      for _, sy in ipairs({ -0.5, 0.5 }) do
        for _, sz in ipairs({ -0.5, 0.5 }) do
          local corner = cf * Vector3.new(size.X * sx, size.Y * sy, size.Z * sz)
          lo = Vector3.new(math.min(lo.X, corner.X), math.min(lo.Y, corner.Y), math.min(lo.Z, corner.Z))
          hi = Vector3.new(math.max(hi.X, corner.X), math.max(hi.Y, corner.Y), math.max(hi.Z, corner.Z))
        end
      end
    end
    return lo, hi
  end

  local function partsOf(container)
    if container:IsA("BasePart") then return { container } end
    local list = {}
    for _, child in ipairs(container:GetDescendants()) do
      if child:IsA("BasePart") then table.insert(list, child) end
    end
    return list
  end

  local function detailOf(container)
    local list = partsOf(container)
    local parts, trim, materials, colors = 0, 0, {}, {}
    for _, part in ipairs(list) do
      parts = parts + 1
      materials[part.Material.Name] = true
      colors[colorKey(part.Color)] = true
      if math.min(part.Size.X, part.Size.Y, part.Size.Z) <= 0.4 then trim = trim + 1 end
    end
    local materialCount, colorCount = 0, 0
    for _ in pairs(materials) do materialCount = materialCount + 1 end
    for _ in pairs(colors) do colorCount = colorCount + 1 end
    return parts, materialCount, colorCount, trim
  end

  -- Geometry quirks: the mistakes that survive a correct part list. Measured, not judged.
  local function quirksOf(container, parts)
    local found = {}
    local n = #parts
    if n < 2 then return found, false, false end
    if n > QUIRK_CAP then return found, true, false end
    local lo, hi = {}, {}
    local shapeCount = {}
    local inset = false
    local floorY = math.huge
    for i = 1, n do
      lo[i], hi[i] = partBox(parts[i])
      if lo[i].Y < floorY then floorY = lo[i].Y end
      local shape = shapeOf(parts[i])
      shapeCount[shape] = (shapeCount[shape] or 0) + 1
    end

    -- One primitive repeated up a column: the silhouette is extruded, not designed.
    local columns = {}
    for i = 1, n do
      local p = parts[i]
      local key = string.format("%s|%.2f|%.2f|%.2f|%.2f", shapeOf(p), p.Size.X, p.Size.Z,
        (lo[i].X + hi[i].X) / 2, (lo[i].Z + hi[i].Z) / 2)
      if not columns[key] then columns[key] = { count = 0, first = p.Name } end
      columns[key].count = columns[key].count + 1
    end
    local stacked = 0
    for _, entry in pairs(columns) do
      if entry.count >= 3 and stacked < 2 then
        stacked = stacked + 1
        table.insert(found, string.format(
          "STACK %d identical copies of one shape share a footprint in %s (first: %s). That is one primitive repeated, not a designed form: the profile has to change as it rises - taper, step, band or overhang instead of another copy",
          entry.count, container:GetFullName(), entry.first))
      end
    end

    for shape, count in pairs(shapeCount) do
      if n >= 8 and shape ~= "Block" and shape ~= "Wedge" and count >= 6 and count / n >= 0.6 then
        table.insert(found, string.format(
          "SAME %d of %d parts in %s are %s: the feature is one primitive rearranged. Build its form from mixed volumes and use the primitive only where it belongs",
          count, n, container:GetFullName(), shape))
      end
    end

    local dup, flush, poke = 0, 0, 0
    local nearest = {}
    for i = 1, n do nearest[i] = math.huge end
    for i = 1, n - 1 do
      for j = i + 1, n do
        local a, b = parts[i], parts[j]
        local ovX = math.min(hi[i].X, hi[j].X) - math.max(lo[i].X, lo[j].X)
        local ovY = math.min(hi[i].Y, hi[j].Y) - math.max(lo[i].Y, lo[j].Y)
        local ovZ = math.min(hi[i].Z, hi[j].Z) - math.max(lo[i].Z, lo[j].Z)
        local dx = math.max(0, -ovX)
        local dy = math.max(0, -ovY)
        local dz = math.max(0, -ovZ)
        local distance = math.sqrt(dx * dx + dy * dy + dz * dz)
        if distance < nearest[i] then nearest[i] = distance end
        if distance < nearest[j] then nearest[j] = distance end

        if ovX > 0 and ovY > 0 and ovZ > 0 then
          local aInside = lo[i].X >= lo[j].X - EPS and hi[i].X <= hi[j].X + EPS
            and lo[i].Y >= lo[j].Y - EPS and hi[i].Y <= hi[j].Y + EPS
            and lo[i].Z >= lo[j].Z - EPS and hi[i].Z <= hi[j].Z + EPS
          local bInside = lo[j].X >= lo[i].X - EPS and hi[j].X <= hi[i].X + EPS
            and lo[j].Y >= lo[i].Y - EPS and hi[j].Y <= hi[i].Y + EPS
            and lo[j].Z >= lo[i].Z - EPS and hi[j].Z <= hi[i].Z + EPS
          inset = inset or aInside or bInside
          local pen = math.min(ovX, ovY, ovZ)
          if poke < 3 and not aInside and not bInside and pen > 0.001 and pen < 0.01 then
            poke = poke + 1
            table.insert(found, string.format(
              "POKE %s enters %s by only %.3f studs: a sliver at the surface that clips and reads as a seam. Seat it properly or pull it clear",
              a.Name, b.Name, pen))
          end
        elseif dup < 3
          and math.abs(a.Size.X - b.Size.X) < 0.01 and math.abs(a.Size.Y - b.Size.Y) < 0.01
          and math.abs(a.Size.Z - b.Size.Z) < 0.01
          and math.abs((lo[i].X + hi[i].X) - (lo[j].X + hi[j].X)) < 0.02
          and math.abs((lo[i].Y + hi[i].Y) - (lo[j].Y + hi[j].Y)) < 0.02
          and math.abs((lo[i].Z + hi[i].Z) - (lo[j].Z + hi[j].Z)) < 0.02
        then
          dup = dup + 1
          table.insert(found, string.format("DUP %s and %s are the same size in the same place", a.Name, b.Name))
        end

        -- Coplanar faces pointing the same way fight even when one part is embedded in the
        -- other, which is exactly how trim laid on a wall clips. So this runs for every pair.
        if flush < 4 then
          local faces = {
            { "right", hi[i].X, hi[j].X, ovY, ovZ },
            { "left", lo[i].X, lo[j].X, ovY, ovZ },
            { "top", hi[i].Y, hi[j].Y, ovX, ovZ },
            { "front", hi[i].Z, hi[j].Z, ovX, ovY },
            { "back", lo[i].Z, lo[j].Z, ovX, ovY },
          }
          for _, face in ipairs(faces) do
            -- A face resting on the ground is covered by the base, so only count faces
            -- that are actually exposed to the camera.
            local onFloor = face[1] == "bottom" and math.abs(face[2] - floorY) < 0.02
            if not onFloor and math.abs(face[2] - face[3]) < EPS and face[4] > 0.08 and face[5] > 0.08 then
              flush = flush + 1
              table.insert(found, string.format(
                "FLUSH %s and %s both put a %s surface on the same plane: two faces there will flicker and clip. Offset one by 0.02 studs or remove the overlap",
                a.Name, b.Name, face[1]))
              break
            end
          end
        end
      end
    end

    local floats = 0
    for i = 1, n do
      -- A part standing on the feature's ground is held by the world, not floating.
      local grounded = lo[i].Y - floorY <= 0.05
      if floats < 2 and not grounded and nearest[i] > 0.03 and nearest[i] <= 0.3 then
        floats = floats + 1
        table.insert(found, string.format(
          "FLOAT %s touches nothing and sits %.2f studs off the nearest part: seat it on a surface or move it clearly away",
          parts[i].Name, nearest[i]))
      end
    end

    return found, false, inset
  end

  local function ladderOf(parts, warnings, materials, colors, trim, inset)
    local shaped = true
    for _, warning in ipairs(warnings) do
      if string.sub(warning, 1, 5) == "STACK" or string.sub(warning, 1, 4) == "SAME" then shaped = false end
    end
    local openings, props = inset, 0
    for _, part in ipairs(parts) do
      if part.Transparency > 0.05 then openings = true end
      local material = part.Material.Name
      if material == "Neon" or material == "Glass" or material == "ForceField"
        or material == "Metal" or part.Reflectance >= 0.1 or part.Transparency > 0.05 then
        props = props + 1
      end
    end
    local order = { "mass", "form", "openings", "trim", "tones", "props" }
    local got = {
      mass = #parts > 0,
      form = #parts >= 6 and shaped,
      openings = openings,
      trim = trim >= 4,
      tones = materials >= 2 and colors >= 3,
      props = props >= 2,
    }
    local reached, nextRung = 0, nil
    for _, rung in ipairs(order) do
      if got[rung] then
        reached = reached + 1
      elseif not nextRung then
        nextRung = rung
      end
    end
    return string.format("LADDER %d/6 next=%s", reached, nextRung or "none")
  end

  local function detailLine(container)
    local parts, materials, colors, trim = detailOf(container)
    local list = partsOf(container)
    local found, skipped, inset = quirksOf(container, list)
    local lines = {
      string.format("DETAIL parts=%d materials=%d colors=%d trim=%d", parts, materials, colors, trim),
      ladderOf(list, found, materials, colors, trim, inset),
    }
    local warnings = {}
    if parts > 0 and parts < 4 then
      table.insert(warnings, string.format(
        "BARE %s has %d part(s): that is a blockout, not a finished feature",
        container:GetFullName(), parts))
    elseif parts > 0 and (parts < 8 or (materials <= 1 and colors <= 1) or (trim == 0 and parts < 20)) then
      table.insert(warnings, string.format(
        "THIN %s parts=%d materials=%d colors=%d trim=%d: it reads as a plain mass. Add its trim, props and two or three surface tones",
        container:GetFullName(), parts, materials, colors, trim))
    end
    if skipped then
      table.insert(lines, string.format("SKIP geometry audit needs a smaller feature: %s has %d parts", container:GetFullName(), parts))
    end
    for _, item in ipairs(found) do table.insert(warnings, item) end
    return table.concat(lines, "\\n"), warnings
  end
`;

function num(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 1000) / 1000;
  return String(rounded);
}

function vec3(value: unknown): [number, number, number] | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const entries = [record.x ?? record.X, record.y ?? record.Y, record.z ?? record.Z];
    if (entries.some((entry) => entry === undefined)) return undefined;
    value = entries;
  }
  if (!Array.isArray(value) || value.length < 3) return undefined;
  const parsed = value.slice(0, 3).map((item) => Number(item));
  if (parsed.some((item) => !Number.isFinite(item))) return undefined;
  return [parsed[0] as number, parsed[1] as number, parsed[2] as number];
}

/**
 * Normalize the loose JSON a model sends into a strict, bounded spec. Duplicate part names
 * are reported rather than merged, because a merge silently builds one part instead of two.
 */
export function normalizeParts(value: unknown): {
  parts: BuildPartSpec[];
  dropped: number;
  duplicates: number;
} {
  const list = Array.isArray(value) ? value : [];
  const parts: BuildPartSpec[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  let duplicates = 0;

  for (const entry of list) {
    const raw = (entry ?? {}) as Record<string, unknown>;
    const size = vec3(raw.size);
    const position = vec3(raw.position ?? raw.pos) ?? (raw.attach ? ([0, 0, 0] as [number, number, number]) : undefined);
    const attach = parseAttach(raw.attach);
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!size || (!position && !attach)) {
      dropped += 1;
      continue;
    }
    const partName = name || `Part${parts.length + 1}`;
    const key = partName.toLowerCase();
    if (seen.has(key)) {
      duplicates += 1;
      continue;
    }
    seen.add(key);
    const part: BuildPartSpec = {
      name: partName,
      size,
      position: position ?? [0, 0, 0],
    };
    if (attach) {
      part.attach = attach;
      part.snapped = true;
    }
    const rotation = vec3(raw.rotation ?? raw.angles);
    if (rotation) part.rotation = rotation;
    if (typeof raw.color === 'string') part.color = raw.color.trim();
    else {
      const rgb = vec3(raw.color);
      if (rgb) part.color = rgb;
    }
    if (typeof raw.material === 'string' && raw.material.trim()) part.material = raw.material.trim();
    const shape = typeof raw.shape === 'string' ? raw.shape.trim().toLowerCase() : '';
    if (shape === 'block' || shape === 'part') part.shape = 'Block';
    else if (shape === 'cylinder') part.shape = 'Cylinder';
    else if (shape === 'ball' || shape === 'sphere') part.shape = 'Ball';
    else if (shape === 'wedge') part.shape = 'Wedge';
    if (typeof raw.transparency === 'number' && Number.isFinite(raw.transparency)) {
      part.transparency = Math.min(1, Math.max(0, raw.transparency));
    }
    if (typeof raw.reflectance === 'number' && Number.isFinite(raw.reflectance)) {
      part.reflectance = Math.min(1, Math.max(0, raw.reflectance));
    }
    if (raw.castShadow === false) part.castShadow = false;
    if (raw.canCollide === false || raw.cancollide === false) part.canCollide = false;
    parts.push(part);
  }

  return { parts, dropped, duplicates };
}

const ATTACH_SIDES: AttachSide[] = ['top', 'bottom', 'left', 'right', 'front', 'back', 'center'];
const ATTACH_ALIGNS: AttachAlign[] = ['start', 'center', 'end'];

function parseAttach(value: unknown): BuildAttach | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  // "on": "Wall.top" is the shorthand a model reaches for first.
  let to = typeof raw.to === 'string' ? raw.to.trim() : '';
  let side = typeof raw.side === 'string' ? raw.side.trim().toLowerCase() : '';
  if (!side && to.includes('.')) {
    const split = to.lastIndexOf('.');
    side = to.slice(split + 1).toLowerCase();
    to = to.slice(0, split);
  }
  if (typeof raw.on === 'string' && !to) {
    const text = raw.on.trim();
    const split = text.lastIndexOf('.');
    to = split > 0 ? text.slice(0, split) : text;
    if (split > 0) side = text.slice(split + 1).toLowerCase();
  }
  if (!to) return undefined;
  const resolvedSide = (ATTACH_SIDES as string[]).includes(side) ? (side as AttachSide) : 'top';
  const alignRaw = typeof raw.align === 'string' ? raw.align.trim().toLowerCase() : '';
  const align = (ATTACH_ALIGNS as string[]).includes(alignRaw) ? (alignRaw as AttachAlign) : 'center';
  const gap = Number(raw.gap);
  const offset = vec3(raw.offset);
  return {
    to,
    side: resolvedSide,
    align,
    gap: Number.isFinite(gap) ? gap : 0,
    ...(offset ? { offset } : {}),
  };
}

function rotationMatrix(degrees: [number, number, number] | undefined): number[] {
  if (!degrees) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const [rx, ry, rz] = degrees.map((value) => (value * Math.PI) / 180) as [number, number, number];
  const [cx, sx] = [Math.cos(rx), Math.sin(rx)];
  const [cy, sy] = [Math.cos(ry), Math.sin(ry)];
  const [cz, sz] = [Math.cos(rz), Math.sin(rz)];
  // Roblox CFrame.Angles composes as Rx * Ry * Rz.
  return [
    cy * cz, -cy * sz, sy,
    cx * sz + sx * sy * cz, cx * cz - sx * sy * sz, -sx * cy,
    sx * sz - cx * sy * cz, sx * cz + cx * sy * sz, cx * cy,
  ];
}

function applyMatrix(matrix: number[], vector: [number, number, number]): [number, number, number] {
  return [
    matrix[0]! * vector[0] + matrix[1]! * vector[1] + matrix[2]! * vector[2],
    matrix[3]! * vector[0] + matrix[4]! * vector[1] + matrix[5]! * vector[2],
    matrix[6]! * vector[0] + matrix[7]! * vector[1] + matrix[8]! * vector[2],
  ];
}

const ATTACH_AXIS: Record<AttachSide, { axis: 0 | 1 | 2; direction: number } | undefined> = {
  right: { axis: 0, direction: 1 },
  left: { axis: 0, direction: -1 },
  top: { axis: 1, direction: 1 },
  bottom: { axis: 1, direction: -1 },
  front: { axis: 2, direction: 1 },
  back: { axis: 2, direction: -1 },
  center: undefined,
};

/**
 * Turn every attach relationship into a world position. Chains resolve in dependency order
 * (a handle attached to a door attached to a wall), and anything that cannot resolve is
 * reported instead of silently landing at the origin.
 */
export function resolvePlacements(parts: BuildPartSpec[]): { parts: BuildPartSpec[]; problems: string[] } {
  const problems: string[] = [];
  const byName = new Map<string, BuildPartSpec>();
  for (const part of parts) byName.set(part.name.toLowerCase(), part);

  const resolved = new Set<BuildPartSpec>();
  const pending: BuildPartSpec[] = [];
  for (const part of parts) {
    if (!part.attach) resolved.add(part);
    else pending.push(part);
  }

  let pass = 0;
  let remaining = pending;
  while (remaining.length > 0 && pass <= parts.length) {
    pass += 1;
    const next: BuildPartSpec[] = [];
    for (const part of remaining) {
      const attach = part.attach!;
      if (attach.to.toLowerCase() === part.name.toLowerCase()) {
        problems.push(`ATTACH ${part.name} is attached to itself; give the anchor a different part.`);
        resolved.add(part);
        continue;
      }
      const anchor = byName.get(attach.to.toLowerCase());
      if (!anchor) {
        problems.push(
          `ATTACH ${part.name} is attached to "${attach.to}", which is not a part in this list. Use the exact part name.`,
        );
        resolved.add(part);
        continue;
      }
      if (!resolved.has(anchor)) {
        next.push(part);
        continue;
      }

      const offset: [number, number, number] = [0, 0, 0];
      const axis = ATTACH_AXIS[attach.side];
      if (axis) {
        const halfAnchor = anchor.size[axis.axis] / 2;
        const halfPart = part.size[axis.axis] / 2;
        offset[axis.axis] = (halfAnchor + halfPart + (attach.gap ?? 0)) * axis.direction;
      }
      for (const other of [0, 1, 2] as const) {
        if (axis && other === axis.axis) continue;
        const halfAnchor = anchor.size[other] / 2;
        const halfPart = part.size[other] / 2;
        if (attach.align === 'start') offset[other] = -halfAnchor + halfPart;
        else if (attach.align === 'end') offset[other] = halfAnchor - halfPart;
        else offset[other] = 0;
      }
      const matrix = rotationMatrix(anchor.rotation);
      const world = applyMatrix(matrix, offset);
      const extra = attach.offset ? applyMatrix(matrix, attach.offset) : [0, 0, 0] as [number, number, number];
      part.position = [
        Math.round((anchor.position[0] + world[0] + extra[0]) * 1000) / 1000,
        Math.round((anchor.position[1] + world[1] + extra[1]) * 1000) / 1000,
        Math.round((anchor.position[2] + world[2] + extra[2]) * 1000) / 1000,
      ];
      resolved.add(part);
    }
    remaining = next;
  }

  for (const part of remaining) {
    problems.push(
      `ATTACH ${part.name} could not be placed: its anchor chain has a cycle (${part.attach?.to}).`,
    );
  }
  return { parts, problems };
}

function colorLiteral(color: string | [number, number, number] | undefined): string {
  if (!color) return '';
  if (Array.isArray(color)) {
    return `Color3.fromRGB(${color.map((item) => Math.round(item)).join(', ')})`;
  }
  const hex = color.replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return '';
  return `Color3.fromRGB(${parseInt(hex.slice(0, 2), 16)}, ${parseInt(hex.slice(2, 4), 16)}, ${parseInt(hex.slice(4, 6), 16)})`;
}

function partLiteral(part: BuildPartSpec): string {
  const fields = [
    `name = ${JSON.stringify(part.name)}`,
    `size = { ${part.size.map(num).join(', ')} }`,
    `pos = { ${part.position.map(num).join(', ')} }`,
  ];
  if (part.rotation) fields.push(`rot = { ${part.rotation.map(num).join(', ')} }`);
  if (part.snapped) fields.push('snapped = true');
  const color = colorLiteral(part.color);
  if (color) fields.push(`color = ${color}`);
  if (part.material) fields.push(`material = ${JSON.stringify(part.material)}`);
  if (part.shape) fields.push(`shape = ${JSON.stringify(part.shape)}`);
  if (typeof part.transparency === 'number') fields.push(`transparency = ${num(part.transparency)}`);
  if (typeof part.reflectance === 'number') fields.push(`reflectance = ${num(part.reflectance)}`);
  if (part.castShadow === false) fields.push('castShadow = false');
  if (part.canCollide === false) fields.push('canCollide = false');
  return `{ ${fields.join(', ')} }`;
}

/**
 * One snippet that creates or updates every part under `path`, then reads the geometry
 * back. Bounded: no waits, no loops over the whole DataModel, capped part count.
 */
export function buildFeatureScript(
  path: string,
  className: string,
  parts: BuildPartSpec[],
  options: { replace?: boolean } = {},
): string {
  const table = parts.map(partLiteral).join(',\n  ');
  return `local ok, result = pcall(function()
  local PATH = ${JSON.stringify(path)}
  local CLASSNAME = ${JSON.stringify(className === 'Folder' ? 'Folder' : 'Model')}
  local REPLACE = ${options.replace ? 'true' : 'false'}
${DETAIL_HELPER}
  local PARTS = {
  ${table}
  }

  local function resolveParent()
    local segments = {}
    for segment in string.gmatch((string.gsub(PATH, "^game%.", "")), "[^%.]+") do
      table.insert(segments, segment)
    end
    local current = game
    for index = 1, #segments do
      local name = segments[index]
      local child = current:FindFirstChild(name)
      if not child then
        child = Instance.new(index == #segments and CLASSNAME or "Folder")
        child.Name = name
        child.Parent = current
      end
      current = child
    end
    return current
  end

  local parent = resolveParent()
  local lines = {}
  local made = {}
  local problems = {}

  local removed = 0
  if REPLACE then
    for _, child in ipairs(parent:GetChildren()) do
      if child:IsA("BasePart") or child:IsA("Model") then
        child:Destroy()
        removed = removed + 1
      end
    end
  end

  for _, spec in ipairs(PARTS) do
    local existing = parent:FindFirstChild(spec.name)
    local part = existing
    local created = false
    if part and not part:IsA("BasePart") then
      part:Destroy()
      part = nil
    end
    if not part then
      part = Instance.new(spec.shape == "Wedge" and "WedgePart" or "Part")
      part.Name = spec.name
      part.Anchored = true
      part.Parent = parent
      created = true
    end
    part.Anchored = true
    part.Size = Vector3.new(spec.size[1], spec.size[2], spec.size[3])
    if spec.rot then
      part.CFrame = CFrame.new(Vector3.new(spec.pos[1], spec.pos[2], spec.pos[3]))
        * CFrame.Angles(math.rad(spec.rot[1]), math.rad(spec.rot[2]), math.rad(spec.rot[3]))
    else
      part.Position = Vector3.new(spec.pos[1], spec.pos[2], spec.pos[3])
    end
    if spec.color then part.Color = spec.color end
    if spec.transparency then part.Transparency = spec.transparency end
    if spec.reflectance then part.Reflectance = spec.reflectance end
    if spec.canCollide == false then part.CanCollide = false end
    if spec.castShadow == false then part.CastShadow = false end
    if spec.material then
      pcall(function() part.Material = Enum.Material[spec.material] end)
    end
    if spec.shape == "Cylinder" or spec.shape == "Ball" then
      pcall(function() part.Shape = Enum.PartType[spec.shape] end)
    end
    table.insert(made, part)
    table.insert(lines, string.format(
      "%s %s (%s) Size=%.3f,%.3f,%.3f Pos=%.3f,%.3f,%.3f",
      created and "CREATED" or "UPDATED",
      spec.name,
      part.ClassName,
      part.Size.X, part.Size.Y, part.Size.Z,
      part.Position.X, part.Position.Y, part.Position.Z
    ))
    if math.min(part.Size.X, part.Size.Y, part.Size.Z) < 0.05 then
      table.insert(problems, "TINY " .. spec.name .. " is under 0.05 studs on an axis")
    end
    if not spec.snapped then
      for axis = 1, 3 do
        local value = ({ part.Position.X, part.Position.Y, part.Position.Z })[axis]
        if math.abs(value * 20 - math.floor(value * 20 + 0.5)) > 0.02 then
          table.insert(problems, string.format("OFFGRID %s axis %d at %.3f (0.05 grid)", spec.name, axis, value))
          break
        end
      end
    end
  end

  local minv = Vector3.new(math.huge, math.huge, math.huge)
  local maxv = Vector3.new(-math.huge, -math.huge, -math.huge)
  for _, part in ipairs(parent:GetDescendants()) do
    if part:IsA("BasePart") then
      for _, sx in ipairs({ -0.5, 0.5 }) do
        for _, sy in ipairs({ -0.5, 0.5 }) do
          for _, sz in ipairs({ -0.5, 0.5 }) do
            local corner = part.CFrame * Vector3.new(part.Size.X * sx, part.Size.Y * sy, part.Size.Z * sz)
            minv = Vector3.new(math.min(minv.X, corner.X), math.min(minv.Y, corner.Y), math.min(minv.Z, corner.Z))
            maxv = Vector3.new(math.max(maxv.X, corner.X), math.max(maxv.Y, corner.Y), math.max(maxv.Z, corner.Z))
          end
        end
      end
    end
  end

  local count = 0
  for _, part in ipairs(parent:GetDescendants()) do
    if part:IsA("BasePart") then count = count + 1 end
  end

  if REPLACE then
    table.insert(lines, 1, string.format("RESET %d old child(ren) removed from %s", removed, parent:GetFullName()))
  end
  table.insert(lines, string.format("PARTS %d", count))
  local detail, detailProblems = detailLine(parent)
  table.insert(lines, detail)
  for _, problem in ipairs(detailProblems) do table.insert(problems, problem) end
  if minv.X < math.huge then
    table.insert(lines, string.format("BOUNDS min=(%.3f, %.3f, %.3f) max=(%.3f, %.3f, %.3f)",
      minv.X, minv.Y, minv.Z, maxv.X, maxv.Y, maxv.Z))
  end
  for _, problem in ipairs(problems) do
    table.insert(lines, "WARN " .. problem)
  end
  return table.concat(lines, "\\n")
end)
if not ok then return "ERROR " .. tostring(result) end
return result`;
}

/**
 * Audit several paths in one bounded call: existence, part count and detail density.
 * The end-of-build check uses this so "the rest of the build" is measured, not assumed.
 */
export function buildAuditScript(paths: string[]): string {
  const list = paths.map((path) => JSON.stringify(path)).join(', ');
  return `local wanted = { ${list} }
local ok, result = pcall(function()
${DETAIL_HELPER}
  local lines = {}
  local minv = Vector3.new(math.huge, math.huge, math.huge)
  local maxv = Vector3.new(-math.huge, -math.huge, -math.huge)
  for _, path in ipairs(wanted) do
    local target = game
    local missing = nil
    local cleaned = string.gsub(path, "^game%.", "")
    for segment in string.gmatch(cleaned, "[^%.]+") do
      if missing then break end
      local child = target:FindFirstChild(segment)
      if child then target = child else missing = segment end
    end
    if missing then
      table.insert(lines, "MISSING " .. path .. " (no child named '" .. tostring(missing) .. "')")
    else
      local count = 0
      if target:IsA("BasePart") then
        count = 1
      else
        for _, child in ipairs(target:GetDescendants()) do
          if child:IsA("BasePart") then count = count + 1 end
        end
      end
      table.insert(lines, string.format("OK %s (%s, %d parts)", target:GetFullName(), target.ClassName, count))
      local detail, warnings = detailLine(target)
      table.insert(lines, detail)
      for _, warning in ipairs(warnings) do table.insert(lines, "WARN " .. warning) end
      if count > 0 then
        local list = { target }
        if not target:IsA("BasePart") then list = target:GetDescendants() end
        for _, part in ipairs(list) do
          if part:IsA("BasePart") then
            for _, sx in ipairs({ -0.5, 0.5 }) do
              for _, sy in ipairs({ -0.5, 0.5 }) do
                for _, sz in ipairs({ -0.5, 0.5 }) do
                  local corner = part.CFrame * Vector3.new(part.Size.X * sx, part.Size.Y * sy, part.Size.Z * sz)
                  minv = Vector3.new(math.min(minv.X, corner.X), math.min(minv.Y, corner.Y), math.min(minv.Z, corner.Z))
                  maxv = Vector3.new(math.max(maxv.X, corner.X), math.max(maxv.Y, corner.Y), math.max(maxv.Z, corner.Z))
                end
              end
            end
          end
        end
      end
    end
  end
  if minv.X < math.huge then
    table.insert(lines, string.format("TOTALBOUNDS min=(%.3f, %.3f, %.3f) max=(%.3f, %.3f, %.3f)",
      minv.X, minv.Y, minv.Z, maxv.X, maxv.Y, maxv.Z))
  end
  return table.concat(lines, "\\n")
end)
if not ok then return "ERROR " .. tostring(result) end
return result`;
}

/** Read an existing feature's geometry without changing it. */
export function inspectBoundsScript(path: string, options: { parts?: boolean } = {}): string {
  return `local ok, result = pcall(function()
${DETAIL_HELPER}
  local SHOW_PARTS = ${options.parts ? 'true' : 'false'}
  local current = game
  local target = current
  local missing = nil
  local cleaned = string.gsub(${JSON.stringify(path)}, "^game%.", "")
  for segment in string.gmatch(cleaned, "[^%.]+") do
    target = target:FindFirstChild(segment)
    if not target then missing = segment break end
  end
  if not target then return "MISSING " .. tostring(missing) end
  local minv = Vector3.new(math.huge, math.huge, math.huge)
  local maxv = Vector3.new(-math.huge, -math.huge, -math.huge)
  local count = 0
  local parts = {}
  if target:IsA("BasePart") then
    parts = { target }
  else
    for _, part in ipairs(target:GetDescendants()) do
      if part:IsA("BasePart") then table.insert(parts, part) end
    end
  end
  for _, part in ipairs(parts) do
    count = count + 1
    for _, sx in ipairs({ -0.5, 0.5 }) do
      for _, sy in ipairs({ -0.5, 0.5 }) do
        for _, sz in ipairs({ -0.5, 0.5 }) do
          local corner = part.CFrame * Vector3.new(part.Size.X * sx, part.Size.Y * sy, part.Size.Z * sz)
          minv = Vector3.new(math.min(minv.X, corner.X), math.min(minv.Y, corner.Y), math.min(minv.Z, corner.Z))
          maxv = Vector3.new(math.max(maxv.X, corner.X), math.max(maxv.Y, corner.Y), math.max(maxv.Z, corner.Z))
        end
      end
    end
  end
  local lines = { string.format("%s (%s, %d parts)", target:GetFullName(), target.ClassName, count) }
  local detail, detailProblems = detailLine(target)
  table.insert(lines, detail)
  for _, problem in ipairs(detailProblems) do
    -- Framing one part is a join inspection, not a feature: a handle is not a blockout.
    if not (target:IsA("BasePart") and (string.sub(problem, 1, 4) == "BARE" or string.sub(problem, 1, 4) == "THIN")) then
      table.insert(lines, "WARN " .. problem)
    end
  end
  if SHOW_PARTS then
    local shown = 0
    for _, part in ipairs(parts) do
      if shown < 80 then
        shown = shown + 1
        table.insert(lines, string.format(
          "PART %s | %s | %.3f,%.3f,%.3f | %s | #%s | %.3f,%.3f,%.3f",
          part.Name, shapeOf(part), part.Size.X, part.Size.Y, part.Size.Z,
          part.Material.Name, part.Color:ToHex(),
          part.Position.X, part.Position.Y, part.Position.Z))
      end
    end
    if count > shown then
      table.insert(lines, string.format("PART ... %d more, not listed", count - shown))
    end
  end
  if minv.X < math.huge then
    table.insert(lines, string.format("BOUNDS min=(%.3f, %.3f, %.3f) max=(%.3f, %.3f, %.3f)",
      minv.X, minv.Y, minv.Z, maxv.X, maxv.Y, maxv.Z))
  else
    table.insert(lines, "BOUNDS none")
  end
  return table.concat(lines, "\\n")
end)
if not ok then return "ERROR " .. tostring(result) end
return result`;
}

export function parseBounds(text: string): Bounds | undefined {
  const match = /BOUNDS min=\(([^)]+)\) max=\(([^)]+)\)/.exec(text);
  if (!match) return undefined;
  const read = (value: string | undefined): [number, number, number] | undefined => {
    if (!value) return undefined;
    const parts = value.split(',').map((item) => Number(item.trim()));
    if (parts.length < 3 || parts.some((item) => !Number.isFinite(item))) return undefined;
    return [parts[0] as number, parts[1] as number, parts[2] as number];
  };
  const min = read(match[1]);
  const max = read(match[2]);
  if (!min || !max) return undefined;
  return { min, max };
}

export type CameraView = 'close' | 'front' | 'above' | 'wide';

const VIEW_DIRS: Record<CameraView, [number, number, number]> = {
  close: [0.7, 0.42, 1],
  front: [0, 0.12, 1],
  above: [0.2, 1, 0.35],
  wide: [1, 0.65, 1],
};

/**
 * Frame a bounding box tightly, in the 3/4 view a player sees. Weak models pick camera
 * positions that end up metres away; this keeps the feature filling the frame.
 */
export function cameraForBounds(
  bounds: Bounds,
  view: CameraView = 'close',
): { camera_position: [number, number, number]; look_at_position: [number, number, number] } {
  const center: [number, number, number] = [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];
  const size: [number, number, number] = [
    Math.abs(bounds.max[0] - bounds.min[0]),
    Math.abs(bounds.max[1] - bounds.min[1]),
    Math.abs(bounds.max[2] - bounds.min[2]),
  ];
  // Fit the feature to the frame instead of guessing a radius multiplier: Studio's default
  // vertical FOV is 70 degrees, so the distance comes from the horizontal span (accounting
  // for the viewport aspect) and the height, whichever binds first.
  const halfV = Math.tan((70 * Math.PI) / 180 / 2);
  const aspect = 1.6;
  const fill = view === 'wide' ? 0.45 : 0.8;
  const span = Math.max(1, Math.hypot(size[0], size[2]));
  const distanceToFitX = span / 2 / (halfV * aspect * fill);
  const distanceToFitY = Math.max(size[1], 1) / 2 / (halfV * fill);
  const distance = Math.max(
    view === 'wide' ? 8 : 4,
    Math.max(distanceToFitX, distanceToFitY) * 1.12 + (view === 'wide' ? 6 : 1),
  );
  const dir = VIEW_DIRS[view];
  const length = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  const camera: [number, number, number] = [
    center[0] + (dir[0] / length) * distance,
    center[1] + (dir[1] / length) * distance,
    center[2] + (dir[2] / length) * distance,
  ];
  const round = (value: number): number => Math.round(value * 100) / 100;
  return {
    camera_position: camera.map(round) as [number, number, number],
    look_at_position: center.map(round) as [number, number, number],
  };
}
