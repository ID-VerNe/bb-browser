function splitTopLevel(input: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let inString = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    const prev = input[i - 1];
    if (char === '"' && prev !== '\\') inString = !inString;
    if (!inString) {
      if (char === '{' || char === '(' || char === '[') depth++;
      if (char === '}' || char === ')' || char === ']') depth--;
      if (depth === 0 && input.slice(i, i + separator.length) === separator) {
        parts.push(current.trim());
        current = "";
        i += separator.length - 1;
        continue;
      }
    }
    current += char;
  }

  if (current.trim()) parts.push(current.trim());
  return parts;
}

function unsupportedJqError(expr: string): Error {
  return new Error(
    `不支持的内置 --jq 表达式: ${expr}\n` +
      "内置 --jq 支持以下语法:\n" +
      "  .field / .[] / .[0] / .[-1] / .[0:5] / .[:5] / .[2:]\n" +
      "  {a, b: .c} / pipe (|) / length / keys / contains(\"text\")\n" +
      "  select(.x == 1 | != | < | <= | > | >=) / select(.name | contains(\"text\"))\n" +
      `需要完整 jq 语法时，请改用管道: bb-browser site ... --json | jq '${expr}'`,
  );
}

function parseLiteral(value: string): unknown {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    return JSON.parse(trimmed);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  const num = Number(trimmed);
  if (!Number.isNaN(num) && trimmed !== "") return num;
  throw unsupportedJqError(value);
}

function jqContains(haystack: unknown, needle: unknown): boolean {
  if (typeof haystack === "string" && typeof needle === "string") {
    return haystack.includes(needle);
  }
  if (Array.isArray(haystack)) {
    if (Array.isArray(needle)) {
      return needle.every((n) => haystack.some((h) => jqContains(h, n)));
    }
    return haystack.some((h) => jqContains(h, needle));
  }
  if (
    haystack !== null &&
    needle !== null &&
    typeof haystack === "object" &&
    typeof needle === "object" &&
    !Array.isArray(haystack) &&
    !Array.isArray(needle)
  ) {
    const hObj = haystack as Record<string, unknown>;
    const nObj = needle as Record<string, unknown>;
    return Object.entries(nObj).every(([k, v]) => Object.hasOwn(hObj, k) && jqContains(hObj[k], v));
  }
  return haystack === needle;
}

function jqLength(value: unknown): number | undefined {
  if (value === null) return 0;
  if (typeof value === "string" || Array.isArray(value)) return value.length;
  if (typeof value === "object") return Object.keys(value).length;
  return undefined;
}

function jqKeys(value: unknown): Array<string | number> | undefined {
  if (Array.isArray(value)) return value.map((_, idx) => idx);
  if (value !== null && typeof value === "object") return Object.keys(value).sort();
  return undefined;
}

function compareValues(left: unknown, op: string, right: unknown): boolean {
  switch (op) {
    case "==":
      return left === right;
    case "!=":
      return left !== right;
    case ">":
      return Number(left) > Number(right);
    case ">=":
      return Number(left) >= Number(right);
    case "<":
      return Number(left) < Number(right);
    case "<=":
      return Number(left) <= Number(right);
    default:
      return false;
  }
}

function getField(value: unknown, field: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[field] : undefined;
}

function applySegment(inputs: unknown[], expr: string): unknown[] {
  if (expr === ".") return inputs;
  if (expr === "length") {
    return inputs.map((item) => jqLength(item));
  }
  if (expr === "keys") {
    return inputs.map((item) => jqKeys(item));
  }
  if (expr.startsWith("contains(") && expr.endsWith(")")) {
    const inner = expr.slice("contains(".length, -1).trim();
    const needle = parseLiteral(inner);
    return inputs.map((item) => jqContains(item, needle));
  }
  if (expr.startsWith("select(") && expr.endsWith(")")) {
    const inner = expr.slice("select(".length, -1).trim();
    const cmpMatch = inner.match(/^(.+?)\s*(==|!=|>=|<=|>|<)\s*(.+)$/);
    if (cmpMatch) {
      const [, leftExpr, op, rightExpr] = cmpMatch;
      const expected = parseLiteral(rightExpr);
      return inputs.filter((item) => {
        const left = applyExpression([item], leftExpr)[0];
        return compareValues(left, op, expected);
      });
    }
    // Support boolean filter expressions like `select(.name | contains("foo"))` or `select(contains("foo"))`
    if (inner.includes("contains(")) {
      return inputs.filter((item) => Boolean(applyExpression([item], inner)[0]));
    }
    throw unsupportedJqError(expr);
  }
  if (expr.startsWith("{") && expr.endsWith("}")) {
    const body = expr.slice(1, -1).trim();
    if (!body) return inputs.map(() => ({}));
    const entries = splitTopLevel(body, ",");
    return inputs.map((item) => {
      const obj: Record<string, unknown> = {};
      for (const entry of entries) {
        const colon = entry.indexOf(":");
        if (colon === -1) {
          const key = entry.trim().replace(/^\./, "");
          obj[key] = applyExpression([item], `.${key}`)[0];
        } else {
          const key = entry.slice(0, colon).trim();
          const valueExpr = entry.slice(colon + 1).trim();
          obj[key] = applyExpression([item], valueExpr)[0];
        }
      }
      return obj;
    });
  }
  if (!expr.startsWith(".")) throw unsupportedJqError(expr);

  let current = inputs;
  let remaining = expr.slice(1);
  while (remaining.length > 0) {
    if (remaining.startsWith("[]")) {
      current = current.flatMap((item) => Array.isArray(item) ? item : []);
      remaining = remaining.slice(2);
    } else if (remaining.startsWith("[")) {
      const sliceMatch = remaining.match(/^\[(-?\d*):(-?\d*)\]/);
      if (sliceMatch && (sliceMatch[1] !== "" || sliceMatch[2] !== "")) {
        const start = sliceMatch[1] === "" ? undefined : Number(sliceMatch[1]);
        const end = sliceMatch[2] === "" ? undefined : Number(sliceMatch[2]);
        current = current.map((item) => {
          if (Array.isArray(item) || typeof item === "string") {
            return item.slice(start, end);
          }
          return undefined;
        });
        remaining = remaining.slice(sliceMatch[0].length);
        continue;
      }
      const match = remaining.match(/^\[(-?\d+)\]/);
      if (!match) throw unsupportedJqError(`.${remaining}`);
      const index = Number(match[1]);
      current = current.map((item) => {
        if (!Array.isArray(item)) return undefined;
        return item[index >= 0 ? index : item.length + index];
      });
      remaining = remaining.slice(match[0].length);
    } else if (remaining.startsWith(".")) {
      remaining = remaining.slice(1);
    } else {
      const match = remaining.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
      if (!match) throw unsupportedJqError(`.${remaining}`);
      const field = match[1];
      current = current.map((item) => getField(item, field));
      remaining = remaining.slice(field.length);
    }
  }
  return current;
}

function applyExpression(inputs: unknown[], expression: string): unknown[] {
  const segments = splitTopLevel(expression.trim(), "|");
  return segments.reduce((current, segment) => applySegment(current, segment.trim()), inputs);
}

export function applyJq(data: unknown, expression: string): unknown[] {
  return applyExpression([data], expression).filter((item) => item !== undefined);
}
