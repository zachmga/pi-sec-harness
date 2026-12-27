// Implements the JSON Schema keywords used by this server's tool definitions.
// This is intentionally not a general-purpose JSON Schema implementation.
export function validateArguments(schema, value, location = "arguments") {
  const fail = (message) => {
    throw Object.assign(new Error(`${location} ${message}`), { code: -32602 });
  };
  switch (schema.type) {
    case "object":
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        fail("must be an object");
      }
      for (const name of schema.required ?? []) {
        if (!Object.hasOwn(value, name)) fail(`is missing required field '${name}'`);
      }
      for (const [name, item] of Object.entries(value)) {
        if (Object.hasOwn(schema.properties ?? {}, name)) {
          validateArguments(schema.properties[name], item, `${location}.${name}`);
        } else if (schema.additionalProperties === false) {
          fail(`contains unknown field '${name}'`);
        }
      }
      break;
    case "array":
      if (!Array.isArray(value)) fail("must be an array");
      value.forEach((item, index) => validateArguments(schema.items, item, `${location}[${index}]`));
      break;
    case "string":
      if (typeof value !== "string") fail("must be a string");
      break;
    case "integer":
      if (!Number.isSafeInteger(value)) fail("must be an integer");
      if (schema.minimum !== undefined && value < schema.minimum) fail(`must be at least ${schema.minimum}`);
      if (schema.maximum !== undefined && value > schema.maximum) fail(`must be at most ${schema.maximum}`);
      break;
    default:
      throw new Error(`Unsupported schema type '${schema.type}'`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    fail(`must be one of ${schema.enum.join(", ")}`);
  }
}
