import { describe, expect, it } from 'vitest';
import { validate, type JsonSchema } from './schema';

/** Les cas de `hub/front` `schema.test.ts`, rejoués sur la copie du serveur. */

const at = (schema: JsonSchema, value: unknown) => validate(schema, value)?.path ?? null;

describe('validate', () => {
  it('type : chaque type, et une liste de types', () => {
    expect(at({ type: 'integer' }, 3)).toBeNull();
    expect(at({ type: 'integer' }, 3.5)).toBe('params');
    expect(at({ type: 'number' }, 3.5)).toBeNull();
    expect(at({ type: 'number' }, Number.NaN)).toBe('params');
    expect(at({ type: 'string' }, 3)).toBe('params');
    expect(at({ type: 'boolean' }, 'true')).toBe('params');
    expect(at({ type: 'object' }, [])).toBe('params');
    expect(at({ type: 'object' }, null)).toBe('params');
    expect(at({ type: 'array' }, {})).toBe('params');
    expect(at({ type: 'null' }, 0)).toBe('params');
    expect(at({ type: ['integer', 'null'] }, null)).toBeNull();
    expect(at({ type: ['integer', 'null'] }, '1')).toBe('params');
  });

  it('enum', () => {
    expect(at({ enum: ['sharp', 'flat'] }, 'flat')).toBeNull();
    expect(at({ enum: ['sharp', 'flat'] }, 'natural')).toBe('params');
  });

  it('minimum et maximum, bornes comprises', () => {
    expect(at({ minimum: -24 }, -24)).toBeNull();
    expect(at({ minimum: -24 }, -25)).toBe('params');
    expect(at({ maximum: 24 }, 24)).toBeNull();
    expect(at({ maximum: 24 }, 25)).toBe('params');
  });

  it('minLength et maxLength', () => {
    expect(at({ minLength: 1 }, '')).toBe('params');
    expect(at({ minLength: 1 }, 'a')).toBeNull();
    expect(at({ maxLength: 3 }, 'abc')).toBeNull();
    expect(at({ maxLength: 3 }, 'abcd')).toBe('params');
  });

  it("items : le rang de l'élément fautif", () => {
    expect(at({ items: { type: 'integer' } }, [1, 2])).toBeNull();
    expect(at({ items: { type: 'integer' } }, [1, '2'])).toBe('params[1]');
  });

  it('minItems et maxItems', () => {
    expect(at({ minItems: 1 }, [])).toBe('params');
    expect(at({ maxItems: 2 }, [1, 2, 3])).toBe('params');
    expect(at({ minItems: 1, maxItems: 2 }, [1, 2])).toBeNull();
  });

  it('required : la clé manquante', () => {
    expect(at({ required: ['part'] }, { part: 1 })).toBeNull();
    expect(at({ required: ['part', 'name'] }, { part: 1 })).toBe('params.name');
  });

  it('properties : le chemin de la propriété, en profondeur', () => {
    const schema: JsonSchema = { type: 'object', properties: { tuning: { type: 'array', items: { type: 'integer', maximum: 127 } } } };
    expect(at(schema, { tuning: [40, 128] })).toBe('params.tuning[1]');
    expect(at(schema, {})).toBeNull();
  });

  it('additionalProperties: false : la clé inconnue', () => {
    expect(at({ type: 'object', properties: { a: {} }, additionalProperties: false }, { a: 1, b: 2 })).toBe('params.b');
    expect(at({ type: 'object', properties: { a: {} } }, { a: 1, b: 2 })).toBeNull();
  });

  it('additionalProperties: false : une clé héritée du prototype reste inconnue', () => {
    const schema: JsonSchema = { type: 'object', properties: { a: {} }, additionalProperties: false };
    expect(at(schema, { a: 1, constructor: 1 })).toBe('params.constructor');
    expect(at(schema, JSON.parse('{"a": 1, "__proto__": {}}'))).toBe('params.__proto__');
  });

  it("un type faux arrête la validation : pas d'erreur de borne sur une chaîne", () => {
    expect(validate({ type: 'integer', minimum: 0 }, 'x', 'params.steps')).toEqual({ path: 'params.steps' });
  });
});
