export type JsonType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';

export interface JsonSchema {
  type?: JsonType | readonly JsonType[];
  description?: string;
  enum?: readonly (string | number | boolean | null)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  required?: readonly string[];
  properties?: Readonly<Record<string, JsonSchema>>;
  additionalProperties?: false;
}

/**
 * Le sous-ensemble de JSON Schema des commandes de l'éditeur : le même objet sert de schéma aux
 * outils du fournisseur et de règle de validation de sa sortie. Copie de
 * `hub/front` `src/containers/score-editor/model/commands/schema.ts`, à garder identique : le
 * serveur écarte ce que l'éditeur refuserait (`schema.spec.ts` rejoue ses cas).
 */

export interface SchemaError {
  path: string;
}

type Check = (schema: JsonSchema, value: unknown, path: string) => SchemaError | null;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const IS_TYPE: Record<JsonType, (value: unknown) => boolean> = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  integer: Number.isInteger,
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};

const failsWhen = (failed: boolean, path: string) => (failed ? { path } : null);

const checkType: Check = ({ type }, value, path) => {
  if (type === undefined) return null;
  const types: readonly JsonType[] = typeof type === 'string' ? [type] : type;
  return failsWhen(!types.some((one) => IS_TYPE[one](value)), path);
};

const checkEnum: Check = (schema, value, path) => failsWhen(schema.enum !== undefined && !schema.enum.some((option) => option === value), path);

const checkMinimum: Check = ({ minimum }, value, path) => failsWhen(minimum !== undefined && typeof value === 'number' && value < minimum, path);

const checkMaximum: Check = ({ maximum }, value, path) => failsWhen(maximum !== undefined && typeof value === 'number' && value > maximum, path);

const checkMinLength: Check = ({ minLength }, value, path) => failsWhen(minLength !== undefined && typeof value === 'string' && value.length < minLength, path);

const checkMaxLength: Check = ({ maxLength }, value, path) => failsWhen(maxLength !== undefined && typeof value === 'string' && value.length > maxLength, path);

const checkMinItems: Check = ({ minItems }, value, path) => failsWhen(minItems !== undefined && Array.isArray(value) && value.length < minItems, path);

const checkMaxItems: Check = ({ maxItems }, value, path) => failsWhen(maxItems !== undefined && Array.isArray(value) && value.length > maxItems, path);

const firstError = (errors: Iterable<SchemaError | null>) => {
  for (const error of errors) if (error) return error;
  return null;
};

const checkItems: Check = ({ items }, value, path) => {
  if (!items || !Array.isArray(value)) return null;
  return firstError(value.map((item, index) => validate(items, item, `${path}[${index}]`)));
};

const checkRequired: Check = ({ required }, value, path) => {
  const missing = required && isObject(value) ? required.find((key) => !Object.hasOwn(value, key)) : undefined;
  return missing === undefined ? null : { path: `${path}.${missing}` };
};

const checkProperties: Check = ({ properties }, value, path) => {
  if (!properties || !isObject(value)) return null;
  return firstError(Object.entries(properties).map(([key, schema]) => (Object.hasOwn(value, key) ? validate(schema, value[key], `${path}.${key}`) : null)));
};

const checkAdditionalProperties: Check = ({ additionalProperties, properties = {} }, value, path) => {
  const extra = additionalProperties === false && isObject(value) ? Object.keys(value).find((key) => !Object.hasOwn(properties, key)) : undefined;
  return extra === undefined ? null : { path: `${path}.${extra}` };
};

/** Le type d'abord : une valeur du mauvais type n'est pas comparée aux bornes. */
const CHECKS: readonly Check[] = [checkType, checkEnum, checkMinimum, checkMaximum, checkMinLength, checkMaxLength, checkMinItems, checkMaxItems, checkItems, checkRequired, checkAdditionalProperties, checkProperties];

/** Le premier chemin fautif de `value`, ou null si elle respecte le schéma. */
export function validate(schema: JsonSchema, value: unknown, path = 'params'): SchemaError | null {
  return firstError(CHECKS.map((check) => check(schema, value, path)));
}
