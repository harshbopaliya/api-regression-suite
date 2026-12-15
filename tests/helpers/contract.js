// Validates real HTTP responses against openapi.yaml with Ajv (JSON Schema 2020-12, as OpenAPI 3.1 uses).
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import YAML from 'yaml';

const SPEC_URL = new URL('../../openapi.yaml', import.meta.url);
export const spec = YAML.parse(readFileSync(SPEC_URL, 'utf8'));

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(spec, 'openapi');

const ptr = (segments) =>
  '/' + segments.map((s) => encodeURIComponent(String(s).replace(/~/g, '~0').replace(/\//g, '~1'))).join('/');

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/** Every (operationId, status) pair the spec documents. */
export const documented = [];
const routes = Object.entries(spec.paths).map(([template, item]) => {
  const re = new RegExp('^' + template.replace(/\{[^}]+\}/g, '[^/]+') + '$');
  for (const m of METHODS) {
    if (!item[m]) continue;
    for (const status of Object.keys(item[m].responses)) documented.push(`${item[m].operationId} ${status}`);
  }
  return { template, re, item };
});

const compiled = new Map();
function validatorFor(pointer) {
  if (!compiled.has(pointer)) compiled.set(pointer, ajv.compile({ $ref: `openapi#${pointer}` }));
  return compiled.get(pointer);
}

/**
 * @returns {{ operation: string|null, errors: string[] }}  errors is empty when the response conforms
 */
export function validateResponse({ method, path, status, body, contentType }) {
  const pathname = path.split('?')[0];
  const route = routes.find((r) => r.re.test(pathname));
  const m = method.toLowerCase();
  if (!route || !route.item[m]) {
    // undocumented route: only the generic 404 error shape is allowed
    return { operation: null, errors: status === 404 ? checkSchema(['components', 'schemas', 'Error'], body) : [`undocumented ${method} ${pathname}`] };
  }
  const op = route.item[m];
  const operation = `${op.operationId} ${status}`;
  let response = op.responses[String(status)];
  let segs = ['paths', route.template, m, 'responses', String(status)];
  if (!response) return { operation, errors: [`status ${status} is not documented for ${op.operationId}`] };
  if (response.$ref) {
    segs = response.$ref.slice(2).split('/');
    response = segs.reduce((o, k) => o[k], spec);
  }
  if (!response.content) return { operation, errors: body === undefined ? [] : ['expected no body'] };
  const errors = [];
  if (!/^application\/json/.test(contentType || '')) errors.push(`content-type ${contentType} is not JSON`);
  errors.push(...checkSchema([...segs, 'content', 'application/json', 'schema'], body));
  return { operation, errors };
}

function checkSchema(segs, body) {
  const v = validatorFor(ptr(segs));
  if (v(body)) return [];
  return v.errors.map((e) => `${e.instancePath || '(root)'} ${e.message}${e.params?.additionalProperty ? `: ${e.params.additionalProperty}` : ''}`);
}

/** Validate a list of logged exchanges; returns human-readable violations. */
export function violations(log) {
  const out = [];
  for (const ex of log) {
    const { errors } = validateResponse(ex);
    for (const e of errors) out.push(`${ex.method} ${ex.path} -> ${ex.status}: ${e}`);
  }
  return out;
}
