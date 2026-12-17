// Structured step output JSON Schema subset (issue #23).
//
// Workers forbid runtime code generation (Ajv/eval/new Function), so this is
// a small hand-written validator for the exact subset the design allows:
//   type, properties, required, additionalProperties, enum, const, items,
//   minLength, maxLength, minItems, maxItems, minimum, maximum,
//   description, title
// Any other keyword is a compile error naming its path (never silently
// ignored). No Node globals, no dependencies, deterministic.

export const OUTPUT_SCHEMA_MAX_BYTES = 8 * 1024;
export const OUTPUT_SCHEMA_MAX_DEPTH = 6;
export const OUTPUT_SCHEMA_MAX_PROPERTIES = 50;
export const OUTPUT_VALUE_MAX_BYTES = 16 * 1024;
export const OUTPUT_VALUE_MAX_DEPTH = 10;
export const OUTPUT_MAX_ERRORS = 10;

export type OutputSchemaScalar = string | number | boolean | null;
export type OutputSchemaType =
  "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

export interface OutputSchema {
  type?: OutputSchemaType;
  title?: string;
  description?: string;
  properties?: Record<string, OutputSchema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: OutputSchemaScalar[];
  const?: OutputSchemaScalar;
  items?: OutputSchema;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
}

export class OutputSchemaError extends Error {
  readonly schemaPath: string;

  constructor(schemaPath: string, message: string) {
    super(message.startsWith(schemaPath) ? message : `${schemaPath}: ${message}`);
    this.name = "OutputSchemaError";
    this.schemaPath = schemaPath;
  }
}

const TYPES: ReadonlySet<string> = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const SUPPORTED_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "enum",
  "const",
  "items",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "description",
  "title",
]);

const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u;
const RESERVED_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is OutputSchemaScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isValidOutputPropertyName(name: string): boolean {
  return PROPERTY_NAME.test(name) && !RESERVED_NAMES.has(name);
}

interface CollectContext {
  errors: string[];
}

function addError(context: CollectContext, path: string, message: string): void {
  context.errors.push(`${path}: ${message}`);
}

function collectSchemaErrors(
  raw: unknown,
  path: string,
  depth: number,
  context: CollectContext,
  requireObjectRoot: boolean,
): OutputSchema | undefined {
  if (!isRecord(raw)) {
    addError(context, path, "must be a JSON Schema object");
    return undefined;
  }
  if (depth > OUTPUT_SCHEMA_MAX_DEPTH) {
    addError(context, path, `schema nesting exceeds maximum depth ${OUTPUT_SCHEMA_MAX_DEPTH}`);
    return undefined;
  }
  let ok = true;
  const fail = (subpath: string, message: string): void => {
    addError(context, subpath, message);
    ok = false;
  };

  for (const key of Object.keys(raw)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      fail(`${path}.${key}`, `unsupported keyword "${key}"`);
    }
  }

  const normalized: OutputSchema = {};

  if (raw["type"] !== undefined) {
    const type = raw["type"];
    if (typeof type !== "string" || !TYPES.has(type)) {
      fail(`${path}.type`, `type must be one string: ${[...TYPES].join(", ")}`);
    } else {
      normalized.type = type as OutputSchemaType;
    }
  } else if (requireObjectRoot) {
    fail(`${path}.type`, 'root output schema must have type "object"');
  }
  if (requireObjectRoot && raw["type"] !== undefined && raw["type"] !== "object") {
    // Already reported by the type check above or explicitly here.
    if (typeof raw["type"] === "string" && TYPES.has(raw["type"])) {
      fail(`${path}.type`, 'root output schema must have type "object"');
    }
  }

  if (raw["title"] !== undefined) {
    if (typeof raw["title"] !== "string") fail(`${path}.title`, "must be a string");
    else normalized.title = raw["title"];
  }
  if (raw["description"] !== undefined) {
    if (typeof raw["description"] !== "string") fail(`${path}.description`, "must be a string");
    else normalized.description = raw["description"];
  }

  let propertyNames: string[] | undefined;
  if (raw["properties"] !== undefined) {
    const properties = raw["properties"];
    if (!isRecord(properties)) {
      fail(`${path}.properties`, "must be an object");
    } else {
      const names = Object.keys(properties);
      if (names.length > OUTPUT_SCHEMA_MAX_PROPERTIES) {
        fail(
          `${path}.properties`,
          `must not declare more than ${OUTPUT_SCHEMA_MAX_PROPERTIES} properties`,
        );
      }
      propertyNames = names;
      const normalizedProperties: Record<string, OutputSchema> = {};
      for (const name of names) {
        if (!PROPERTY_NAME.test(name)) {
          fail(
            `${path}.properties.${name}`,
            "property name must match ^[A-Za-z_][A-Za-z0-9_-]{0,63}$",
          );
          continue;
        }
        if (RESERVED_NAMES.has(name)) {
          fail(`${path}.properties.${name}`, `property name "${name}" is not allowed`);
          continue;
        }
        const child = collectSchemaErrors(
          properties[name],
          `${path}.properties.${name}`,
          depth + 1,
          context,
          false,
        );
        if (child !== undefined) normalizedProperties[name] = child;
      }
      normalized.properties = normalizedProperties;
    }
  }

  if (raw["required"] !== undefined) {
    const required = raw["required"];
    if (!Array.isArray(required)) {
      fail(`${path}.required`, "must be an array of property names");
    } else {
      const names = new Set<string>();
      for (const item of required) {
        if (typeof item !== "string") {
          fail(`${path}.required`, "must contain only property names");
          continue;
        }
        if (names.has(item)) {
          fail(`${path}.required`, `lists property "${item}" more than once`);
          continue;
        }
        names.add(item);
        if (propertyNames === undefined || !propertyNames.includes(item)) {
          fail(`${path}.required`, `references "${item}" which is not in properties`);
        }
      }
      normalized.required = [...required] as string[];
    }
  }

  if (raw["additionalProperties"] !== undefined) {
    if (typeof raw["additionalProperties"] !== "boolean") {
      fail(`${path}.additionalProperties`, "must be a boolean");
    } else {
      normalized.additionalProperties = raw["additionalProperties"];
    }
  }

  if (raw["enum"] !== undefined) {
    const values = raw["enum"];
    if (!Array.isArray(values) || values.length === 0) {
      fail(`${path}.enum`, "must be a non-empty array of scalar values");
    } else if (values.some((value) => !isScalar(value))) {
      fail(`${path}.enum`, "values must be scalars (string, number, boolean, null)");
    } else {
      normalized.enum = [...values] as OutputSchemaScalar[];
    }
  }

  if (raw["const"] !== undefined) {
    if (!isScalar(raw["const"])) {
      fail(`${path}.const`, "must be a scalar (string, number, boolean, null)");
    } else {
      normalized.const = raw["const"];
    }
  }

  if (raw["items"] !== undefined) {
    if (!isRecord(raw["items"])) {
      fail(`${path}.items`, "must be a single schema object");
    } else {
      const child = collectSchemaErrors(raw["items"], `${path}.items`, depth + 1, context, false);
      if (child !== undefined) normalized.items = child;
    }
  }

  for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (raw[key] === undefined) continue;
    if (!isNonNegativeInteger(raw[key])) {
      fail(`${path}.${key}`, "must be a non-negative integer");
    } else {
      normalized[key] = raw[key] as number;
    }
  }
  if (
    typeof normalized.minLength === "number" &&
    typeof normalized.maxLength === "number" &&
    normalized.minLength > normalized.maxLength
  ) {
    fail(`${path}.minLength`, "must not exceed maxLength");
  }
  if (
    typeof normalized.minItems === "number" &&
    typeof normalized.maxItems === "number" &&
    normalized.minItems > normalized.maxItems
  ) {
    fail(`${path}.minItems`, "must not exceed maxItems");
  }

  for (const key of ["minimum", "maximum"] as const) {
    if (raw[key] === undefined) continue;
    const value = raw[key];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      fail(`${path}.${key}`, "must be a finite number");
    } else {
      normalized[key] = value;
    }
  }
  if (
    typeof normalized.minimum === "number" &&
    typeof normalized.maximum === "number" &&
    normalized.minimum > normalized.maximum
  ) {
    fail(`${path}.minimum`, "must not exceed maximum");
  }

  return ok ? normalized : undefined;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function jsonSizeCheck(schema: unknown, path: string, context: CollectContext): void {
  let serialized: string;
  try {
    const value = JSON.stringify(schema);
    if (value === undefined) {
      addError(context, path, "must be JSON");
      return;
    }
    serialized = value;
  } catch {
    addError(context, path, "must be JSON");
    return;
  }
  if (byteLength(serialized) > OUTPUT_SCHEMA_MAX_BYTES) {
    addError(context, path, `schema exceeds ${OUTPUT_SCHEMA_MAX_BYTES} bytes of JSON`);
  }
}

/** Collect every schema validation error (paths included) for compile-time reporting. */
export function collectOutputSchemaErrors(schema: unknown, basePath = "output.schema"): string[] {
  const context: CollectContext = { errors: [] };
  jsonSizeCheck(schema, basePath, context);
  collectSchemaErrors(schema, basePath, 1, context, true);
  return context.errors;
}

/** Compile/validate the schema subset; throws OutputSchemaError naming the path. */
export function compileOutputSchema(schema: unknown, basePath = "output.schema"): OutputSchema {
  const errors = collectOutputSchemaErrors(schema, basePath);
  if (errors.length > 0) {
    throw new OutputSchemaError(basePath, errors[0]!);
  }
  const normalized = collectSchemaErrors(
    JSON.parse(JSON.stringify(schema)) as unknown,
    basePath,
    1,
    { errors: [] },
    true,
  );
  if (normalized === undefined) {
    throw new OutputSchemaError(basePath, "invalid output schema");
  }
  return normalized;
}

/** Walk a schema to a field path (properties only; expressions have no index syntax). */
export function outputSchemaAtPath(
  schema: OutputSchema,
  path: readonly string[],
): OutputSchema | undefined {
  let current: OutputSchema | undefined = schema;
  for (const segment of path) {
    if (current === undefined) return undefined;
    if (!current.properties || !Object.hasOwn(current.properties, segment)) return undefined;
    current = current.properties[segment];
  }
  return current;
}

/** Finite enum/const choices of the field at `path`, or undefined when not finite. */
export function finiteOutputChoicesAtPath(
  schema: OutputSchema,
  path: readonly string[],
): readonly OutputSchemaScalar[] | undefined {
  const node = outputSchemaAtPath(schema, path);
  if (node === undefined) return undefined;
  if (node.enum !== undefined) return node.enum;
  if (node.const !== undefined) return [node.const];
  return undefined;
}

// --- output value validation ------------------------------------------------

type JsonCheck = { ok: true; depth: number } | { ok: false; reason: "json" | "depth" };

function inspectJson(value: unknown, depth: number): JsonCheck {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return { ok: true, depth };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, depth } : { ok: false, reason: "json" };
  }
  if (typeof value !== "object") return { ok: false, reason: "json" };
  const nextDepth = depth + 1;
  if (nextDepth > OUTPUT_VALUE_MAX_DEPTH) return { ok: false, reason: "depth" };
  if (Array.isArray(value)) {
    let maxDepth = nextDepth;
    for (const item of value) {
      const result = inspectJson(item, nextDepth);
      if (!result.ok) return result;
      if (result.depth > maxDepth) maxDepth = result.depth;
    }
    return { ok: true, depth: maxDepth };
  }
  let maxDepth = nextDepth;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const result = inspectJson(record[key], nextDepth);
    if (!result.ok) return result;
    if (result.depth > maxDepth) maxDepth = result.depth;
  }
  return { ok: true, depth: maxDepth };
}

function formatSchemaValue(value: OutputSchemaScalar): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  return JSON.stringify(value);
}

function joinPath(path: string, segment: string): string {
  return `${path}.${segment}`;
}

class ErrorCollector {
  readonly errors: string[] = [];

  add(message: string): boolean {
    if (this.errors.length >= OUTPUT_MAX_ERRORS) return false;
    this.errors.push(message);
    return this.errors.length < OUTPUT_MAX_ERRORS;
  }

  full(): boolean {
    return this.errors.length >= OUTPUT_MAX_ERRORS;
  }
}

function validateNode(
  schema: OutputSchema,
  value: unknown,
  path: string,
  collector: ErrorCollector,
): void {
  if (collector.full()) return;

  if (schema.type !== undefined) {
    const typeOk =
      schema.type === "object"
        ? typeof value === "object" && value !== null && !Array.isArray(value)
        : schema.type === "array"
          ? Array.isArray(value)
          : schema.type === "string"
            ? typeof value === "string"
            : schema.type === "number"
              ? typeof value === "number" && Number.isFinite(value)
              : schema.type === "integer"
                ? typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)
                : schema.type === "boolean"
                  ? typeof value === "boolean"
                  : value === null;
    if (!typeOk) {
      const expected =
        schema.type === "integer"
          ? "an integer"
          : schema.type === "object"
            ? "an object"
            : schema.type === "array"
              ? "an array"
              : schema.type === "null"
                ? "null"
                : `a ${schema.type}`;
      if (!collector.add(`${path} must be ${expected}`)) return;
      return;
    }
  }

  if (schema.enum !== undefined) {
    const matched = schema.enum.some((choice) => choice === value);
    if (!matched) {
      if (
        !collector.add(`${path} must be one of: ${schema.enum.map(formatSchemaValue).join(", ")}`)
      ) {
        return;
      }
    }
  }
  if (schema.const !== undefined) {
    if (schema.const !== value) {
      if (!collector.add(`${path} must equal ${formatSchemaValue(schema.const)}`)) return;
    }
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      if (!collector.add(`${path} must be at least ${schema.minLength} characters long`)) return;
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      if (!collector.add(`${path} must be at most ${schema.maxLength} characters long`)) return;
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) {
      if (!collector.add(`${path} must be at least ${schema.minimum}`)) return;
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      if (!collector.add(`${path} must be at most ${schema.maximum}`)) return;
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      if (!collector.add(`${path} must have at least ${schema.minItems} items`)) return;
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      if (!collector.add(`${path} must have at most ${schema.maxItems} items`)) return;
    }
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        if (collector.full()) return;
        validateNode(schema.items, value[index], `${path}[${index}]`, collector);
      }
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    if (schema.required !== undefined) {
      for (const name of schema.required) {
        if (!Object.hasOwn(record, name) || record[name] === undefined) {
          if (!collector.add(`${joinPath(path, name)} is required`)) return;
        }
      }
    }
    const keys = Object.keys(record);
    if (schema.additionalProperties === false) {
      for (const key of keys) {
        if (!Object.hasOwn(properties, key)) {
          if (!collector.add(`${path} contains properties that are not allowed`)) return;
          break;
        }
      }
    }
    for (const [name, childSchema] of Object.entries(properties)) {
      if (collector.full()) return;
      if (!Object.hasOwn(record, name) || record[name] === undefined) continue;
      validateNode(childSchema, record[name], joinPath(path, name), collector);
    }
  }
}

/**
 * Validate a submitted output against a compiled output schema. Returns up
 * to 10 messages such as `output.kind must be one of: question, code`.
 * Messages may include schema values but never submitted values.
 */
export function validateOutput(schema: OutputSchema, value: unknown): string[] {
  if (value === undefined) return ["output is required"];
  const inspected = inspectJson(value, 0);
  if (!inspected.ok) {
    return [
      inspected.reason === "depth"
        ? `output exceeds the maximum nesting depth of ${OUTPUT_VALUE_MAX_DEPTH}`
        : "output must be valid JSON",
    ];
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return ["output must be valid JSON"];
  }
  if (byteLength(serialized) > OUTPUT_VALUE_MAX_BYTES) {
    return [`output exceeds the maximum size of ${OUTPUT_VALUE_MAX_BYTES} bytes`];
  }
  const collector = new ErrorCollector();
  validateNode(schema, value, "output", collector);
  return collector.errors;
}

/** Deep clone a normalized schema via JSON (always plain JSON data). */
export function cloneOutputSchema(schema: OutputSchema): OutputSchema {
  return JSON.parse(JSON.stringify(schema)) as OutputSchema;
}
