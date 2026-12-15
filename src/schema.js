// A small JSON-shape validator, so Sureship has no runtime dependencies.
// A schema is a plain object: { type, required, properties, items, enum, pattern,
// min, max, minLength, maxLength, additionalProperties }. It returns a list of readable errors.

function typeOf(v) {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function typeOk(v, type) {
  const t = typeOf(v);
  if (type === 'number') return t === 'number' || t === 'integer';
  return t === type;
}

export function validate(value, schema, path = '$') {
  const errors = [];
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : null;
  if (types && !types.some((t) => typeOk(value, t))) {
    errors.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
    return errors;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: does not match ${schema.pattern}`);
    }
    if (schema.minLength != null && value.length < schema.minLength) {
      errors.push(`${path}: must be at least ${schema.minLength} characters`);
    }
    if (schema.maxLength != null && value.length > schema.maxLength) {
      errors.push(`${path}: must be at most ${schema.maxLength} characters`);
    }
  }
  if (typeof value === 'number') {
    if (schema.min != null && value < schema.min) errors.push(`${path}: must be >= ${schema.min}`);
    if (schema.max != null && value > schema.max) errors.push(`${path}: must be <= ${schema.max}`);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => errors.push(...validate(item, schema.items, `${path}[${i}]`)));
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(`${path}.${key}: is required`);
    }
    const props = schema.properties || {};
    for (const [key, v] of Object.entries(value)) {
      if (props[key]) {
        errors.push(...validate(v, props[key], `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: is not a known field`);
      } else if (typeof schema.additionalProperties === 'object') {
        errors.push(...validate(v, schema.additionalProperties, `${path}.${key}`));
      }
    }
  }
  return errors;
}

export class SchemaError extends Error {
  constructor(what, errors) {
    super(`${what} is not valid:\n  - ${errors.join('\n  - ')}`);
    this.name = 'SchemaError';
    this.errors = errors;
  }
}

export function assertValid(value, schema, what) {
  const errors = validate(value, schema);
  if (errors.length) throw new SchemaError(what, errors);
  return value;
}
