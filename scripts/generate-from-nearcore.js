#!/usr/bin/env node
/**
 * generate-from-nearcore.js
 *
 * Reads nearcore's auto-generated openapi.json and produces/updates
 * per-operation YAML files under rpcs/ for the page-model generator to consume.
 *
 * Usage:
 *   node scripts/generate-from-nearcore.js [path-to-openapi.json]
 *
 * Default path: ../nearcore/chain/jsonrpc/openapi/openapi.json
 */

const fs = require('fs');
const path = require('path');
const {
  LEAF_TYPE_MAP,
  BLOCK_ID_SCHEMA,
  TX_EXECUTION_STATUS_SCHEMA,
  QUERY_RESPONSE_MAP,
  OPERATIONS,
  DEPRECATED_METHODS,
  PARAM_DESCRIPTIONS,
  PARAM_ENUM_OVERRIDES,
} = require('./nearcore-operation-map');
const {
  getRpcExampleParamOverride,
} = require('./rpc-example-config');
const {
  writeGeneratedNearcoreSourceJson,
} = require('./nearcore-source-metadata');

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------
const RPCS_DIR = path.resolve(__dirname, '..', 'rpcs');
const DEFAULT_SPEC_PATH = path.resolve(__dirname, '..', '..', 'nearcore', 'chain', 'jsonrpc', 'openapi', 'openapi.json');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Deep-clone a plain JSON-serialisable object. */
function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/** Resolve a $ref string like "#/components/schemas/AccountId" → schema object */
function resolveRef(spec, ref) {
  if (!ref || !ref.startsWith('#/')) return null;
  const parts = ref.replace('#/', '').split('/');
  let node = spec;
  for (const p of parts) {
    node = node?.[p];
    if (node === undefined) return null;
  }
  return node;
}

/**
 * Resolve a schema that may be a $ref, returning the resolved schema.
 * If it is not a $ref, return the original. Does NOT follow chains.
 */
function deref(spec, schema) {
  if (!schema) return schema;
  if (schema.$ref) return resolveRef(spec, schema.$ref);
  return schema;
}

/**
 * Recursively flatten a nearcore schema into a self-contained schema suitable
 * for a mike-docs YAML file. Resolves $refs, applies LEAF_TYPE_MAP, inlines
 * properties up to `maxDepth` levels.
 */
function flattenSchema(spec, schema, depth = 0, maxDepth = 2) {
  if (!schema) return { type: 'object' };

  // Handle $ref
  if (schema.$ref) {
    const refName = schema.$ref.split('/').pop();
    // Check leaf types first
    if (LEAF_TYPE_MAP[refName]) return clone(LEAF_TYPE_MAP[refName]);
    if (refName === 'BlockId') return clone(BLOCK_ID_SCHEMA);
    if (refName === 'TxExecutionStatus') return clone(TX_EXECUTION_STATUS_SCHEMA);
    // Resolve and recurse
    const resolved = resolveRef(spec, schema.$ref);
    if (!resolved) return { type: 'object', description: `Unresolved: ${refName}` };
    return flattenSchema(spec, resolved, depth, maxDepth);
  }

  // Handle allOf — merge properties
  if (schema.allOf) {
    // Single-item allOf with extra fields (default, description) — resolve and carry over
    if (schema.allOf.length === 1) {
      const flat = flattenSchema(spec, schema.allOf[0], depth, maxDepth);
      if (flat) {
        if (schema.default !== undefined && flat.default === undefined) flat.default = schema.default;
        if (schema.description && !flat.description) flat.description = schema.description;
        return flat;
      }
    }
    const merged = { type: 'object', properties: {}, required: [] };
    for (const part of schema.allOf) {
      const flat = flattenSchema(spec, part, depth, maxDepth);
      if (!flat) continue;
      if (flat.properties) Object.assign(merged.properties, flat.properties);
      if (flat.required) merged.required.push(...flat.required);
      if (flat.description && !merged.description) merged.description = flat.description;
    }
    if (merged.required.length === 0) delete merged.required;
    if (Object.keys(merged.properties).length === 0) delete merged.properties;
    return merged;
  }

  // Handle anyOf/oneOf — for response schemas, just note it; for simple cases, pick first
  if (schema.anyOf || schema.oneOf) {
    const variants = schema.anyOf || schema.oneOf;
    // If it has properties alongside anyOf (like RpcQueryResponse), merge
    if (schema.properties) {
      const result = { type: 'object' };
      const props = {};
      // Flatten the top-level properties
      for (const [key, val] of Object.entries(schema.properties)) {
        props[key] = flattenSchema(spec, val, depth + 1, maxDepth);
      }
      // anyOf items contribute additional properties
      for (const variant of variants) {
        const flat = flattenSchema(spec, variant, depth + 1, maxDepth);
        if (flat && flat.properties) Object.assign(props, flat.properties);
      }
      result.properties = props;
      if (schema.required) result.required = [...schema.required];
      return result;
    }
    // Nullable pattern: anyOf with a null enum. Only when one of the two
    // variants really is null. This branch used to take every two-variant
    // union, so two real types (nearcore 2.15's TransactionEnvelopeView
    // signed | external_call and StateInitView deterministic | universal,
    // and RpcCongestionLevelRequest block+shard | chunk) came out as "first
    // variant or null"; those are handled after the string-enum check below.
    const isNullVariant = (v) => Boolean(v && (v.nullable || (v.enum && v.enum[0] === null)));
    if (variants.length === 2 && variants.filter(isNullVariant).length === 1) {
      const nonNull = variants.find(v => !isNullVariant(v));
      const flat = flattenSchema(spec, nonNull, depth, maxDepth);
      if (flat) {
        // OpenAPI 3.1: express nullability without the deprecated nullable keyword
        if (flat.oneOf) {
          // Add null variant to oneOf
          flat.oneOf.push({ type: 'null' });
        } else if (Array.isArray(flat.type)) {
          if (!flat.type.includes('null')) flat.type.push('null');
        } else {
          flat.type = flat.type ? [flat.type, 'null'] : ['object', 'null'];
        }
        // An Option<T> field's doc comment sits beside the anyOf, not on T.
        if (schema.description && !flat.description) flat.description = schema.description;
        return flat;
      }
    }
    // All-string-enum pattern: oneOf where every variant is a string enum (like TxExecutionStatus)
    if (variants.every(v => v.type === 'string' && v.enum && v.enum.length === 1)) {
      const allEnums = variants.map(v => v.enum[0]);
      const result = { type: 'string', enum: allEnums };
      const desc = variants.find(v => v.description)?.description;
      if (desc) result.description = 'Desired level of execution status guarantee';
      return result;
    }
    // Two real variants: keep documenting the first one, as the generator
    // always has (congestion_level's params form is built from it), but
    // without claiming it can be null. Give a type a LEAF_TYPE_MAP entry when
    // the first variant alone would mislead (see StateInitView).
    if (variants.length === 2 && !variants.some(isNullVariant)) {
      const flat = flattenSchema(spec, variants[0], depth, maxDepth);
      if (flat) return flat;
    }
    // Simple: just describe it
    return { type: 'object', description: 'One of multiple possible types' };
  }

  // Null-only enum (params: null)
  if (schema.nullable && schema.enum && schema.enum[0] === null) {
    return null;  // signals no params
  }

  // Simple string/integer/number/boolean with no $ref
  if (schema.type === 'string' || schema.type === 'integer' || schema.type === 'number' || schema.type === 'boolean') {
    const result = { type: schema.type };
    if (schema.enum) result.enum = schema.enum;
    if (schema.description) result.description = schema.description;
    if (schema.format) result.format = schema.format;
    if (schema.default !== undefined) result.default = schema.default;
    if (schema.minimum !== undefined) result.minimum = schema.minimum;
    // OpenAPI 3.1: use type array instead of nullable: true
    if (schema.nullable) result.type = [schema.type, 'null'];
    return result;
  }

  // Array
  if (schema.type === 'array') {
    const result = { type: 'array' };
    if (schema.items) {
      if (depth < maxDepth) {
        result.items = flattenSchema(spec, schema.items, depth + 1, maxDepth);
      } else {
        result.items = { type: 'object' };
      }
    }
    if (schema.description) result.description = schema.description;
    return result;
  }

  // Object with properties
  if (schema.type === 'object' || schema.properties) {
    const result = { type: 'object' };
    if (schema.description) result.description = schema.description;
    if (depth >= maxDepth) return result;
    if (schema.properties) {
      result.properties = {};
      for (const [key, val] of Object.entries(schema.properties)) {
        result.properties[key] = flattenSchema(spec, val, depth + 1, maxDepth);
      }
    }
    if (schema.required) result.required = [...schema.required];
    return result;
  }

  return { type: 'object' };
}

// ---------------------------------------------------------------------------
// Response schema extraction
// ---------------------------------------------------------------------------

/**
 * Given a nearcore response schema name like
 * "JsonRpcResponse_for_RpcBlockResponse_and_RpcBlockError",
 * extract and flatten the success result type.
 */
function extractResponseSchema(spec, responseSchemaName) {
  const respSchema = spec.components?.schemas?.[responseSchemaName];
  if (!respSchema) return { type: 'object' };

  // The response schema has oneOf: [{result: $ref}, {error: $ref}]
  // plus properties: {id, jsonrpc}
  if (respSchema.oneOf) {
    const successVariant = respSchema.oneOf.find(v =>
      v.properties?.result || v.required?.includes('result')
    );
    if (successVariant?.properties?.result) {
      const flat = flattenSchema(spec, successVariant.properties.result, 0, 2);
      return flat || { type: 'object' };
    }
  }

  return { type: 'object' };
}

/**
 * Get the response schema name from a nearcore path definition.
 */
function getResponseSchemaName(pathDef) {
  const respContent = pathDef?.post?.responses?.['200']?.content?.['application/json']?.schema;
  if (respContent?.$ref) {
    return respContent.$ref.split('/').pop();
  }
  return null;
}

// ---------------------------------------------------------------------------
// Query method decomposition
// ---------------------------------------------------------------------------

/**
 * Extract the _by_finality variant for a given request_type from the
 * /query path's RpcQueryRequest oneOf.
 */
function extractQueryVariant(spec, requestType) {
  const rqr = spec.components?.schemas?.RpcQueryRequest;
  if (!rqr?.oneOf) return null;

  const variantTitle = `${requestType}_by_finality`;
  const variant = rqr.oneOf.find(v => v.title === variantTitle);
  if (!variant?.allOf) return null;

  // allOf[0] = block reference ({finality: ...})
  // allOf[1] = query-specific params ({request_type, account_id, ...})
  const blockRef = variant.allOf[0];
  const queryParams = variant.allOf[1];

  // Merge into a flat params schema
  const params = { type: 'object', properties: {}, required: [] };

  // Add request_type from the query params
  if (queryParams.properties) {
    for (const [key, val] of Object.entries(queryParams.properties)) {
      params.properties[key] = flattenSchema(spec, val, 0, 2);
    }
  }
  if (queryParams.required) params.required.push(...queryParams.required);

  // Add finality from block ref
  if (blockRef.properties) {
    for (const [key, val] of Object.entries(blockRef.properties)) {
      params.properties[key] = flattenSchema(spec, val, 0, 2);
    }
  }
  if (blockRef.required) params.required.push(...blockRef.required);

  return params;
}

/**
 * Backfill portal-curated field descriptions on a params schema for fields
 * that nearcore schemars doesn't annotate. Only applied when the upstream
 * description is empty, so nearcore improvements flow through unchanged when
 * they land.
 */
function applyParamDescriptions(paramsSchema) {
  if (!paramsSchema?.properties) return paramsSchema;
  for (const [key, val] of Object.entries(paramsSchema.properties)) {
    if (val && (!val.description || String(val.description).trim() === '') && PARAM_DESCRIPTIONS[key]) {
      val.description = PARAM_DESCRIPTIONS[key];
    }
  }
  return paramsSchema;
}

/**
 * Widen portal-curated enums that nearcore's schemars annotation states more
 * narrowly than the running node accepts. Applied by name, like
 * applyParamDescriptions, but wins by presence rather than backfilling: the
 * whole point is to correct a value that IS present and is wrong. Keep entries
 * strictly additive to what nearcore declares, and delete them once upstream
 * widens. See PARAM_ENUM_OVERRIDES in nearcore-operation-map.js.
 */
function applyParamEnums(paramsSchema) {
  if (!paramsSchema?.properties) return paramsSchema;
  for (const [key, val] of Object.entries(paramsSchema.properties)) {
    const override = PARAM_ENUM_OVERRIDES[key];
    if (val && Array.isArray(val.enum) && override) {
      val.enum = [...override];
    }
  }
  return paramsSchema;
}

/**
 * Apply per-operation curated field descriptions to a flattened schema's
 * top-level properties. Unlike applyParamDescriptions (a global map that only
 * backfills empty fields by name), these are explicit per-op overrides that
 * win by presence — used where nearcore leaves a field undocumented and the
 * generic leaf-type description (e.g. StoreKey → "Base64-encoded storage key")
 * would otherwise show through, or where the field is on the response side that
 * PARAM_DESCRIPTIONS never reaches. Scoped to one operation so a field name
 * means the same thing everywhere it is applied. Delete an entry to defer back
 * to nearcore once upstream annotations land.
 */
function applyFieldDescriptions(schema, overrides) {
  if (!schema || !overrides || !schema.properties) return schema;
  for (const [key, description] of Object.entries(overrides)) {
    if (schema.properties[key]) {
      schema.properties[key].description = description;
    }
  }
  return schema;
}

// ---------------------------------------------------------------------------
// Per-operation YAML generation
// ---------------------------------------------------------------------------

// The single source of truth for RPC server declarations, used for both the
// per-operation leaf specs and the aggregate rpcs/openapi.yaml below.
//
// All four endpoints are declared because all four genuinely serve these
// methods. Archival is an ADDITIONAL endpoint, needed only to reach records
// older than the standard RPC's retention window — never a replacement. Which
// endpoint a given docs example executes against is portal-owned metadata and
// lives in scripts/rpc-example-config.js (ARCHIVAL_EXAMPLES), not here.
const DEFAULT_SERVERS = [
  { url: 'https://rpc.mainnet.fastnear.com', description: 'Mainnet' },
  { url: 'https://rpc.testnet.fastnear.com', description: 'Testnet' },
  { url: 'https://archival-rpc.mainnet.fastnear.com', description: 'Mainnet Archival' },
  { url: 'https://archival-rpc.testnet.fastnear.com', description: 'Testnet Archival' },
];

// Collects description-source warnings during a generation run.
// Consumed by main() for the end-of-run report.
const DESCRIPTION_WARNINGS = [];

/**
 * Map an operation to the nearcore OpenAPI path we should consult for its
 * schemars-authored description. Returns null for types that have no
 * meaningful parent path (custom).
 */
function getNearcorePathForOp(op) {
  if (op.type === 'simple') return op.nearcorePath || null;
  if (op.type === 'query') return '/query';
  if (op.type === 'block_variant') return '/block';
  if (op.type === 'chunk_variant') return '/chunk';
  if (op.type === 'gas_variant') return '/gas_price';
  if (op.type === 'validators_variant') return '/validators';
  return null;
}

/**
 * Return the trimmed schemars-authored description for the nearcore path
 * an operation maps to, or null if absent.
 */
function getSchemarsDescription(spec, op) {
  const nearcorePath = getNearcorePathForOp(op);
  if (!nearcorePath) return null;
  const pathObj = spec?.paths?.[nearcorePath];
  if (!pathObj) return null;
  const raw = pathObj.post?.description || pathObj.get?.description || null;
  if (!raw) return null;
  const trimmed = String(raw).trim();
  return trimmed || null;
}

/**
 * Resolve the final description for an operation under schemars-aware
 * precedence, and emit warnings for dead overrides or coverage gaps.
 *
 * Precedence:
 *   - type === 'simple'     → curated (op.description) if set; else schemars;
 *                             else existingYaml. Curated presence counts as
 *                             an explicit override of the upstream text.
 *   - decomposed variants   → curated first (one schemars description covers
 *                             many variants, so upstream is too generic);
 *                             else existingYaml; schemars is diagnostic only.
 *   - type === 'custom'     → curated only (no nearcore source).
 *
 * Warnings:
 *   - dead-override: curated matches schemars byte-for-byte (the override
 *     adds no value; drop op.description to defer to upstream).
 *   - gap: no source produced a description at all.
 */
function resolveDescription(spec, op, existingYaml) {
  const curated = typeof op.description === 'string' ? op.description.trim() : '';
  const schemars = getSchemarsDescription(spec, op);
  const existing =
    (existingYaml?.paths?.['/']?.post?.description || existingYaml?.info?.description || '')
      .toString()
      .trim();

  let description;
  let source;

  if (op.type === 'simple') {
    if (curated) {
      description = curated;
      source = 'operation-map (override)';
    } else if (schemars) {
      description = schemars;
      source = 'schemars (nearcore)';
    } else if (existing) {
      description = existing;
      source = 'existing YAML (fallback)';
    } else {
      description = undefined;
      source = 'none';
    }
  } else {
    // decomposed and custom: curated first, existing YAML as fallback
    if (curated) {
      description = curated;
      source = 'operation-map';
    } else if (existing) {
      description = existing;
      source = 'existing YAML (fallback)';
    } else {
      description = undefined;
      source = 'none';
    }
  }

  if (op.type === 'simple' && curated && schemars && curated === schemars) {
    DESCRIPTION_WARNINGS.push({
      kind: 'dead-override',
      operationId: op.operationId,
      file: op.file,
      message: 'operation-map description is byte-identical to schemars; drop op.description to defer to upstream',
    });
  }
  if (!description) {
    DESCRIPTION_WARNINGS.push({
      kind: 'gap',
      operationId: op.operationId,
      file: op.file,
      message: `no description from any source (type=${op.type})`,
    });
  }
  if (op.type === 'simple' && !curated && !schemars) {
    DESCRIPTION_WARNINGS.push({
      kind: 'schemars-missing',
      operationId: op.operationId,
      file: op.file,
      message: `no schemars description at ${getNearcorePathForOp(op)}; upstream nearcore regression or missing annotation`,
    });
  }

  return { description, source };
}

// ---------------------------------------------------------------------------
// FastNEAR gateway auth
// ---------------------------------------------------------------------------
// A FastNEAR API key may be sent as an `Authorization: Bearer` header or an
// `apiKey` query parameter. The empty requirement `{}` mirrors the gateway
// contract as it stands; the docs deliberately do not describe or advertise
// keyless access anywhere in prose, labels, or response text. The gateway
// rejects an unrecognized key with 403 text/plain "Invalid API key". Wording
// mirrors fastnear-api-server-rs src/openapi.rs `set_security` so the RPC and
// REST surfaces read the same.
const FASTNEAR_SECURITY_SCHEMES = {
  BearerAuth: {
    type: 'http',
    scheme: 'bearer',
    description:
      'FastNEAR API key as an `Authorization: Bearer` header. Preferred for backends, workers, and proxies because it keeps the key out of URLs and logs.',
  },
  ApiKeyAuth: {
    type: 'apiKey',
    in: 'query',
    name: 'apiKey',
    description:
      'FastNEAR API key as the `apiKey` query parameter. Handy for curl or clients that cannot set headers, but the key can end up in URLs, logs, and shell history.',
  },
};
const FASTNEAR_SECURITY = [{}, { BearerAuth: [] }, { ApiKeyAuth: [] }];
const INVALID_API_KEY_RESPONSE = {
  description: 'The supplied API key was not recognized.',
  content: {
    'text/plain': {
      schema: { type: 'string' },
      example: 'Invalid API key',
    },
  },
};

/**
 * Build the full operation YAML structure for a given operation config entry.
 */
function buildOperationYaml(spec, op, existingYaml) {
  const method = getMethodName(spec, op);
  const paramsSchema = applyFieldDescriptions(
    applyParamEnums(applyParamDescriptions(getParamsSchema(spec, op))),
    op.fieldDescriptions?.request
  );
  const responseResult = applyFieldDescriptions(
    getResponseResult(spec, op),
    op.fieldDescriptions?.response
  );
  const postExtensions = op.extensions ? clone(op.extensions) : {};
  const { description: resolvedDescription } = resolveDescription(spec, op, existingYaml);
  const postOperation = {
    operationId: op.operationId,
    summary: op.summary || existingYaml?.paths?.['\/']?.post?.summary,
    description: resolvedDescription,
    ...postExtensions,
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: buildRequestSchema(method, paramsSchema),
        },
      },
    },
    responses: {
      '200': {
        description: 'Successful response',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/JsonRpcResponse' },
          },
        },
      },
      '403': clone(INVALID_API_KEY_RESPONSE),
    },
  };

  // Start with existing or build fresh
  const doc = {
    openapi: '3.1.0',
    info: {
      title: `NEAR Protocol RPC: ${op.summary}`,
      description: resolvedDescription || existingYaml?.info?.description,
      version: existingYaml?.info?.version || '1.0.0',
    },
    servers: DEFAULT_SERVERS,
    paths: {
      '/': {
        post: postOperation,
      },
    },
    security: clone(FASTNEAR_SECURITY),
    components: {
      securitySchemes: clone(FASTNEAR_SECURITY_SCHEMES),
      schemas: {
        JsonRpcResponse: buildJsonRpcResponseSchema(responseResult, existingYaml),
      },
    },
  };

  // Preserve existing examples
  const existingExamples = existingYaml?.paths?.['\/']?.post?.requestBody?.content?.['application/json']?.examples;
  if (existingExamples) {
    doc.paths['/'].post.requestBody.content['application/json'].examples = existingExamples;
  } else {
    // Generate placeholder examples
    doc.paths['/'].post.requestBody.content['application/json'].examples =
      generatePlaceholderExamples(method, paramsSchema, op);
  }

  return doc;
}

/**
 * Determine the JSON-RPC method name for an operation.
 */
function getMethodName(spec, op) {
  if (op.type === 'query') return 'query';
  if (op.type === 'block_variant') return 'block';
  if (op.type === 'chunk_variant') return 'chunk';
  if (op.type === 'gas_variant') return 'gas_price';
  if (op.type === 'validators_variant') return 'validators';
  if (op.type === 'simple' && op.nearcorePath) {
    // The method name is the path without leading /
    const reqSchemaName = `JsonRpcRequest_for_${op.nearcorePath.slice(1)}`;
    const reqSchema = spec.components?.schemas?.[reqSchemaName];
    if (reqSchema?.properties?.method?.enum?.[0]) {
      return reqSchema.properties.method.enum[0];
    }
    return op.nearcorePath.slice(1);
  }
  return op.operationId;
}

/**
 * Extract the params schema for an operation.
 */
function getParamsSchema(spec, op) {
  if (op.paramsSchemaOverride) {
    return clone(op.paramsSchemaOverride);
  }

  switch (op.type) {
    case 'query': {
      return extractQueryVariant(spec, op.requestType);
    }
    case 'block_variant': {
      if (op.variant === 'by_height') {
        return {
          type: 'object',
          required: ['block_id'],
          properties: {
            block_id: { type: 'integer', description: 'Block height to query' },
          },
        };
      }
      if (op.variant === 'by_hash') {
        return {
          type: 'object',
          required: ['block_id'],
          properties: {
            block_id: { type: 'string', description: 'Base58-encoded block hash' },
          },
        };
      }
      return null;
    }
    case 'chunk_variant': {
      if (op.variant === 'by_hash') {
        return {
          type: 'object',
          required: ['chunk_id'],
          properties: {
            chunk_id: { type: 'string', description: 'Base58-encoded chunk hash' },
          },
        };
      }
      if (op.variant === 'by_block_shard') {
        return {
          type: 'object',
          required: ['block_id', 'shard_id'],
          properties: {
            block_id: clone(BLOCK_ID_SCHEMA),
            shard_id: { type: 'integer', description: 'Shard identifier' },
          },
        };
      }
      return null;
    }
    case 'gas_variant': {
      if (op.variant === 'null') {
        return {
          type: 'array',
          items: { type: 'null' },
          _arrayParams: true,
          _example: [null],
        };
      }
      if (op.variant === 'by_block') {
        return {
          type: 'object',
          required: ['block_id'],
          properties: {
            block_id: clone(BLOCK_ID_SCHEMA),
          },
        };
      }
      return null;
    }
    case 'validators_variant': {
      if (op.variant === 'current') {
        return {
          type: 'array',
          items: { type: 'null' },
          maxItems: 1,
          minItems: 1,
          _arrayParams: true,
          _example: [null],
        };
      }
      if (op.variant === 'by_epoch') {
        return {
          type: 'object',
          required: ['epoch_id'],
          properties: {
            epoch_id: { type: 'string', description: 'Base58-encoded epoch identifier hash' },
          },
        };
      }
      return null;
    }
    case 'simple': {
      const reqSchemaName = `JsonRpcRequest_for_${op.nearcorePath.slice(1)}`;
      const reqSchema = spec.components?.schemas?.[reqSchemaName];
      if (!reqSchema?.properties?.params) return null;
      const paramsRef = reqSchema.properties.params;
      const paramsSchema = deref(spec, paramsRef);
      if (!paramsSchema) return null;

      // Null params (health, status, etc.)
      if (paramsSchema.nullable && paramsSchema.enum && paramsSchema.enum[0] === null) {
        return {
          type: 'array',
          maxItems: 0,
          _arrayParams: true,
          _example: [],
          description: 'Empty array as this method takes no parameters',
        };
      }

      // Empty object params (split_storage_info, etc.)
      if (paramsSchema.type === 'object' && !paramsSchema.properties && !paramsSchema.oneOf && !paramsSchema.anyOf) {
        return {
          type: 'array',
          maxItems: 0,
          _arrayParams: true,
          _example: [],
          description: 'Empty array as this method takes no parameters',
        };
      }

      // Flatten the params
      return flattenSchema(spec, paramsSchema, 0, 2);
    }
    case 'custom':
      return null;  // custom operations keep their existing schemas
    default:
      return null;
  }
}

// nearcore path whose 200 response a decomposed variant type shares.
const DECOMPOSED_VARIANT_SOURCE_PATHS = {
  block_variant: '/block',
  chunk_variant: '/chunk',
  gas_variant: '/gas_price',
  validators_variant: '/validators',
};

/**
 * Get the flattened response result schema for an operation.
 */
function getResponseResult(spec, op) {
  if (op.type === 'query') {
    const responseTypeName = QUERY_RESPONSE_MAP[op.requestType];
    if (responseTypeName) {
      const responseType = spec.components?.schemas?.[responseTypeName];
      if (responseType) {
        return flattenSchema(spec, responseType, 0, 2);
      }
    }
    return { type: 'object' };
  }

  // Decomposed variants share the response of the nearcore path they split
  // from, so resolve the schema name from that path's 200 response instead of
  // hardcoding it. The names used to be hardcoded as
  // `JsonRpcResponse_for_Rpc<X>Response_and_RpcError`, which nearcore never
  // emitted (its error types are per-method: RpcBlockError, RpcChunkError, …),
  // so these results silently fell back to `{ type: 'object' }` and the YAML
  // kept whatever result it already had. Fail loudly rather than repeat that.
  const sourcePath = DECOMPOSED_VARIANT_SOURCE_PATHS[op.type];
  if (sourcePath) {
    const schemaName = getResponseSchemaName(spec.paths?.[sourcePath]);
    if (!schemaName || !spec.components?.schemas?.[schemaName]) {
      throw new Error(
        `Cannot resolve the response schema for ${op.operationId} (${op.type}): ` +
        `nearcore path ${sourcePath} has no resolvable 200 response $ref (got ${schemaName}).`
      );
    }
    return extractResponseSchema(spec, schemaName);
  }

  if (op.type === 'simple' && op.nearcorePath) {
    const pathDef = spec.paths?.[op.nearcorePath];
    if (pathDef) {
      const schemaName = getResponseSchemaName(pathDef);
      if (schemaName) {
        return extractResponseSchema(spec, schemaName);
      }
    }
    return { type: 'object' };
  }

  return null;
}

/**
 * Build the JSON-RPC request body schema.
 */
function buildRequestSchema(method, paramsSchema) {
  const schema = {
    type: 'object',
    required: ['jsonrpc', 'id', 'method', 'params'],
    properties: {
      jsonrpc: { type: 'string', enum: ['2.0'] },
      id: { type: 'string', example: 'fastnear' },
      method: { type: 'string', enum: [method] },
    },
  };

  if (!paramsSchema) {
    schema.properties.params = { type: 'array', maxItems: 0, description: 'Empty array as this method takes no parameters' };
  } else if (paramsSchema._arrayParams) {
    // Array-style params (gas_price [null], validators [null], health [], etc.)
    const p = { type: paramsSchema.type || 'array' };
    if (paramsSchema.items) p.items = paramsSchema.items;
    if (paramsSchema.maxItems !== undefined) p.maxItems = paramsSchema.maxItems;
    if (paramsSchema.minItems !== undefined) p.minItems = paramsSchema.minItems;
    if (paramsSchema.description) p.description = paramsSchema.description;
    if (paramsSchema._example) p.example = paramsSchema._example;
    schema.properties.params = p;
  } else {
    schema.properties.params = cleanSchema(paramsSchema);
  }

  return schema;
}

/**
 * Remove internal markers from a schema.
 */
function cleanSchema(schema) {
  if (!schema) return schema;
  const result = { ...schema };
  delete result._arrayParams;
  delete result._example;
  return result;
}

/**
 * Build the JsonRpcResponse component schema, preserving existing
 * hand-written response detail if present.
 */
function buildJsonRpcResponseSchema(responseResult, existingYaml) {
  // If existing file has custom response schema with properties beyond the
  // bare minimum, preserve it but merge in any new fields from nearcore.
  const existingResult = existingYaml?.components?.schemas?.JsonRpcResponse?.properties?.result;

  const result = {
    type: 'object',
    required: ['jsonrpc', 'id'],
    properties: {
      jsonrpc: { type: 'string', enum: ['2.0'] },
      id: { oneOf: [{ type: 'string' }, { type: 'number' }] },
      result: buildMergedResult(responseResult, existingResult),
      error: {
        type: 'object',
        properties: {
          code: { type: 'integer' },
          message: { type: 'string' },
          data: { type: 'object' },
        },
      },
    },
  };

  return result;
}

/**
 * Merge nearcore response result with existing hand-written result schema.
 * Nearcore provides the structure; existing provides descriptions & extras.
 */
function buildMergedResult(nearcoreResult, existingResult) {
  // A scalar result (a hash, a number) has no structure to hand-curate, so
  // nearcore's type wins and only a missing description is filled in. Without
  // this, broadcast_tx_async kept `type: string` after nearcore 2.15 made its
  // result nullable (null for an external contract call).
  const nearcoreTypes = [].concat(nearcoreResult?.type || []);
  if (nearcoreTypes.length > 0 && !nearcoreTypes.includes('object') && !nearcoreTypes.includes('array')) {
    const merged = clone(nearcoreResult);
    if (existingResult?.description && !merged.description) merged.description = existingResult.description;
    return merged;
  }

  if (!nearcoreResult || !nearcoreResult.properties) {
    // No structured nearcore result — use existing or generic
    if (existingResult && existingResult.properties) return existingResult;
    if (existingResult && existingResult.description) return existingResult;
    if (nearcoreResult) return nearcoreResult;
    return { type: 'object' };
  }

  // If no existing, just use nearcore
  if (!existingResult || !existingResult.properties) {
    return nearcoreResult;
  }

  // Merge: nearcore structure wins, but preserve existing descriptions
  const merged = clone(nearcoreResult);
  for (const [key, val] of Object.entries(existingResult.properties)) {
    if (merged.properties[key]) {
      // Preserve existing description if nearcore doesn't have one
      if (val.description && !merged.properties[key].description) {
        merged.properties[key].description = val.description;
      }
    } else {
      // Existing has a field nearcore doesn't — keep it (hand-written extra)
      merged.properties[key] = val;
    }
  }
  if (existingResult.description && !merged.description) {
    merged.description = existingResult.description;
  }

  return merged;
}

/**
 * Generate placeholder examples for an operation.
 */
function generatePlaceholderExamples(method, paramsSchema, op) {
  const baseParams = buildExampleParams(method, paramsSchema, op);
  const buildParams = (network) => ({
    ...(clone(op?.exampleParamsByNetwork?.[network] || baseParams) || {}),
    ...(getRpcExampleParamOverride(op?.operationId, network) || {}),
  });

  return {
    mainnet: {
      summary: `${op.summary} (Mainnet)`,
      value: {
        jsonrpc: '2.0',
        id: 'fastnear',
        method: method,
        params: buildParams('mainnet'),
      },
    },
    testnet: {
      summary: `${op.summary} (Testnet)`,
      value: {
        jsonrpc: '2.0',
        id: 'fastnear',
        method: method,
        params: buildParams('testnet'),
      },
    },
  };
}

/**
 * Build example params for placeholder examples.
 */
function buildExampleParams(method, paramsSchema, op) {
  if (!paramsSchema) return [];
  if (paramsSchema._arrayParams && paramsSchema._example !== undefined) {
    return paramsSchema._example;
  }
  if (paramsSchema.type !== 'object' || !paramsSchema.properties) return {};

  const result = {};
  for (const [key, val] of Object.entries(paramsSchema.properties)) {
    result[key] = getExampleValue(key, val, op);
  }
  return result;
}

/**
 * Generate an example value for a schema property.
 */
function getExampleValue(key, schema, op) {
  if (schema.example !== undefined) return schema.example;
  if (schema.enum) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;

  // Common field names
  const examples = {
    request_type: op?.requestType || 'view_account',
    account_id: 'example.near',
    finality: 'final',
    block_id: 12345,
    shard_id: 0,
    method_name: 'get_info',
    args_base64: 'e30=',
    prefix_base64: '',
    public_key: 'ed25519:example',
    tx_hash: 'ExampleTxHash',
    transaction_hash: 'ExampleTxHash',
    sender_account_id: 'example.near',
    sender_id: 'example.near',
    receiver_id: 'example.near',
    receipt_id: 'ExampleReceiptId',
    light_client_head: 'ExampleBlockHash',
    block_hash: 'ExampleBlockHash',
    last_block_hash: 'ExampleBlockHash',
    epoch_id: 'ExampleEpochId',
    chunk_id: 'ExampleChunkHash',
    signed_tx_base64: 'ExampleBase64EncodedTransaction',
    wait_until: 'EXECUTED_OPTIMISTIC',
    code_hash: 'ExampleCodeHash',
    type: 'receipt',
  };

  if (examples[key] !== undefined) return examples[key];

  // Type-based fallbacks
  if (schema.type === 'string') return 'example';
  if (schema.type === 'integer' || schema.type === 'number') return 0;
  if (schema.type === 'boolean') return false;
  if (schema.type === 'array') return [];
  if (schema.type === 'object') return {};
  return null;
}

// ---------------------------------------------------------------------------
// YAML serialisation (minimal, no external deps)
// ---------------------------------------------------------------------------

/**
 * Serialise a JavaScript object to YAML string.
 * Handles the subset of YAML needed for OpenAPI operation files.
 */
function toYaml(obj, indent = 0) {
  return yamlValue(obj, indent, true);
}

function yamlValue(val, indent, isTopLevel = false) {
  if (val === null || val === undefined) return 'null';
  if (val === true) return 'true';
  if (val === false) return 'false';
  if (typeof val === 'number') return String(val);
  if (typeof val === 'string') return yamlString(val, indent);
  if (Array.isArray(val)) return yamlArray(val, indent);
  if (typeof val === 'object') return yamlObject(val, indent, isTopLevel);
  return String(val);
}

function yamlString(s, indent = 0) {
  // Empty string needs quoting
  if (s === '') return '""';
  // Strings that look like special YAML values or contain special chars
  if (/^(true|false|null|yes|no|on|off|\d+(\.\d+)?|0x[0-9a-f]+)$/i.test(s)) return `"${s}"`;
  if (/[\n\r]/.test(s)) {
    // Multi-line string — content must be indented past the parent key
    return '|-\n' + s.split('\n').map(line => '  '.repeat(indent + 1) + line).join('\n');
  }
  if (/[:{}\[\],&*?|>!'"%@`#]/.test(s) || s.startsWith('- ') || s.startsWith(' ')) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

function yamlArray(arr, indent) {
  if (arr.length === 0) return '[]';
  // Short arrays of primitives can be inline
  if (arr.length <= 4 && arr.every(v => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
    const items = arr.map(v => v === null ? 'null' : yamlValue(v, 0));
    const inline = `[${items.join(', ')}]`;
    if (inline.length < 80) return inline;
  }
  const prefix = '  '.repeat(indent);
  const lines = [];
  for (const item of arr) {
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const entries = Object.entries(item);
      if (entries.length > 0) {
        // A nested object or block array renders as '\n…': no space before it.
        const entryLine = (lead, k, v) => {
          const rendered = yamlValue(v, indent + 2);
          return `${lead}${k}:${rendered.startsWith('\n') ? '' : ' '}${rendered}`;
        };
        const [firstKey, firstVal] = entries[0];
        lines.push(entryLine(`${prefix}- `, firstKey, firstVal));
        for (let i = 1; i < entries.length; i++) {
          const [k, v] = entries[i];
          lines.push(entryLine(`${prefix}  `, k, v));
        }
        continue;
      }
    }
    lines.push(`${prefix}- ${yamlValue(item, indent + 1)}`);
  }
  return '\n' + lines.join('\n');
}

function yamlObject(obj, indent, isTopLevel = false) {
  const entries = Object.entries(obj);
  if (entries.length === 0) return '{}';

  const prefix = '  '.repeat(indent);
  const lines = [];

  for (const [key, val] of entries) {
    const safeKey = /[:{}\[\],&*?|>!'"%@`# ]/.test(key) || key === '' ? `"${key}"` : key;

    if (val !== null && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0) {
      lines.push(`${prefix}${safeKey}:`);
      const childLines = yamlObject(val, indent + 1).split('\n').filter(l => l.trim());
      lines.push(...childLines);
    } else if (Array.isArray(val)) {
      const arrStr = yamlArray(val, indent + 1);
      if (arrStr.startsWith('\n')) {
        lines.push(`${prefix}${safeKey}:${arrStr}`);
      } else {
        lines.push(`${prefix}${safeKey}: ${arrStr}`);
      }
    } else {
      lines.push(`${prefix}${safeKey}: ${yamlValue(val, indent + 1)}`);
    }
  }

  if (isTopLevel) return lines.join('\n');
  return '\n' + lines.join('\n');
}

// ---------------------------------------------------------------------------
// YAML parsing (minimal, for reading existing files)
// ---------------------------------------------------------------------------

/**
 * Parse a simple YAML file. Handles the subset used in mike-docs operation files.
 * For robustness, falls back to JSON.parse of a transformed string.
 *
 * This is intentionally simple — it handles:
 * - Top-level keys
 * - Nested objects
 * - Arrays (inline and block)
 * - Quoted and unquoted strings
 * - null, true, false, numbers
 * - $ref strings
 */
function parseYaml(text) {
  const lines = text.split('\n');
  return parseYamlLines(lines, 0, 0).value;
}

function parseYamlLines(lines, startIdx, baseIndent) {
  const result = {};
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    const stripped = line.replace(/\s+$/, '');

    // Skip empty lines and comments
    if (stripped === '' || stripped.trimStart().startsWith('#')) {
      i++;
      continue;
    }

    const lineIndent = line.search(/\S/);
    if (lineIndent < baseIndent) break;  // dedented, return to parent
    if (lineIndent > baseIndent && i > startIdx) break;  // shouldn't happen at this level

    // Array item
    if (stripped.trimStart().startsWith('- ')) {
      // We're in an array context, handled by parseYamlArray
      break;
    }

    // Key: value
    const match = stripped.match(/^(\s*)([\w$"'/~.]+)\s*:\s*(.*)/);
    if (!match) {
      i++;
      continue;
    }

    const key = match[2].replace(/^["']|["']$/g, '');
    let valueStr = match[3].trim();

    if (valueStr === '' || valueStr === '|-') {
      // Check for nested content
      const nextNonEmpty = findNextNonEmptyLine(lines, i + 1);
      if (nextNonEmpty !== null) {
        const nextIndent = lines[nextNonEmpty].search(/\S/);
        if (nextIndent > lineIndent) {
          if (lines[nextNonEmpty].trimStart().startsWith('- ')) {
            const arr = parseYamlArray(lines, nextNonEmpty, nextIndent);
            result[key] = arr.value;
            i = arr.nextIdx;
            continue;
          } else if (valueStr === '|-') {
            // Multi-line string
            const mlResult = parseMultilineString(lines, i + 1, nextIndent);
            result[key] = mlResult.value;
            i = mlResult.nextIdx;
            continue;
          } else {
            const nested = parseYamlLines(lines, nextNonEmpty, nextIndent);
            result[key] = nested.value;
            i = nested.nextIdx;
            continue;
          }
        }
      }
      result[key] = null;
      i++;
      continue;
    }

    // Inline value
    result[key] = parseYamlScalar(valueStr);
    i++;
  }

  return { value: result, nextIdx: i };
}

function parseYamlArray(lines, startIdx, baseIndent) {
  const result = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    const stripped = line.replace(/\s+$/, '');

    if (stripped === '' || stripped.trimStart().startsWith('#')) {
      i++;
      continue;
    }

    const lineIndent = line.search(/\S/);
    if (lineIndent < baseIndent) break;

    if (!stripped.trimStart().startsWith('- ')) {
      break;
    }

    const afterDash = stripped.trimStart().slice(2);

    // Inline array: - value or - key: value (object start)
    const kvMatch = afterDash.match(/^([\w$"'/~.]+)\s*:\s*(.*)/);
    if (kvMatch) {
      // Object item starting with first key
      const firstKey = kvMatch[1].replace(/^["']|["']$/g, '');
      const firstVal = kvMatch[2].trim();
      const obj = {};
      obj[firstKey] = firstVal === '' ? null : parseYamlScalar(firstVal);

      // Check for more keys at indent+2
      const nextNonEmpty = findNextNonEmptyLine(lines, i + 1);
      if (nextNonEmpty !== null) {
        const nextIndent = lines[nextNonEmpty].search(/\S/);
        if (nextIndent > lineIndent && !lines[nextNonEmpty].trimStart().startsWith('- ')) {
          const rest = parseYamlLines(lines, nextNonEmpty, nextIndent);
          Object.assign(obj, rest.value);
          i = rest.nextIdx;
          result.push(obj);
          continue;
        }
      }
      result.push(obj);
      i++;
      continue;
    }

    // Simple scalar item
    result.push(parseYamlScalar(afterDash));
    i++;
  }

  return { value: result, nextIdx: i };
}

function parseMultilineString(lines, startIdx, baseIndent) {
  const parts = [];
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i];
    const stripped = line.replace(/\s+$/, '');
    if (stripped === '') {
      parts.push('');
      i++;
      continue;
    }
    const lineIndent = line.search(/\S/);
    if (lineIndent < baseIndent) break;
    parts.push(stripped.slice(baseIndent));
    i++;
  }
  // Strip trailing empty lines
  while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return { value: parts.join('\n'), nextIdx: i };
}

function findNextNonEmptyLine(lines, startIdx) {
  for (let i = startIdx; i < lines.length; i++) {
    const stripped = lines[i].replace(/\s+$/, '');
    if (stripped !== '' && !stripped.trimStart().startsWith('#')) return i;
  }
  return null;
}

function parseYamlScalar(s) {
  s = s.trim();
  if (s === '') return null;
  if (s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;

  // Inline array: [a, b, c]
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (inner === '') return [];
    return inner.split(',').map(v => parseYamlScalar(v.trim()));
  }

  // Inline object: {}
  if (s === '{}') return {};

  // Quoted strings
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }

  // $ref value
  if (s.startsWith("'#/") || s.startsWith('"#/')) {
    return s.slice(1, -1);
  }

  // Number
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s);

  return s;
}

// ---------------------------------------------------------------------------
// Aggregate openapi.yaml generation
// ---------------------------------------------------------------------------

function generateAggregateYaml(operations) {
  const categories = {};
  for (const op of operations) {
    const cat = op.category || 'other';
    if (!categories[cat]) categories[cat] = [];
    categories[cat].push(op);
  }

  const lines = [
    'openapi: 3.1.0',
    'info:',
    '  title: FastNEAR RPC',
    '  description: |-',
    '    NEAR Protocol JSON RPC',
    '',
    '    Send your FastNEAR API key as an `Authorization: Bearer` header (preferred) or an `apiKey` query parameter. An unrecognized key is rejected with 403.',
    '',
    '    For exhaustive list of endpoints, refer to the [NEAR documentation](https://docs.near.org/api/rpc/transactions).',
    '  version: "1.0.0"',
    'servers:',
    ...DEFAULT_SERVERS.flatMap((server) => [
      `  - url: "${server.url}"`,
      `    description: "${server.description}"`,
    ]),
    '',
    'paths:',
  ];

  const categoryLabels = {
    account: 'Account operations',
    block: 'Block operations',
    contract: 'Contract operations',
    protocol: 'Protocol operations',
    transaction: 'Transaction operations',
    validators: 'Validator operations',
  };

  const categoryOrder = ['account', 'block', 'contract', 'protocol', 'transaction', 'validators'];

  for (const cat of categoryOrder) {
    const ops = categories[cat];
    if (!ops || ops.length === 0) continue;

    lines.push(`  # ${categoryLabels[cat] || cat}`);
    for (const op of ops) {
      const innerPath = op.aggregateRefPath || '/';
      const innerPathEncoded = innerPath.replace(/~/g, '~0').replace(/\//g, '~1');
      const refPath = `./${op.file}#/paths/${innerPathEncoded}`;
      lines.push(`  /${op.operationId}:`);
      lines.push(`    $ref: '${refPath}'`);
    }
    lines.push('');
  }

  // Document-level auth applies to every $ref'd operation.
  lines.push(
    toYaml({
      security: FASTNEAR_SECURITY,
      components: { securitySchemes: FASTNEAR_SECURITY_SCHEMES },
    })
  );

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// File I/O
// ---------------------------------------------------------------------------

function readExistingYaml(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    return parseYaml(content);
  } catch (e) {
    return null;
  }
}

function writeYamlFile(filePath, doc) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const content = toYaml(doc);
  fs.writeFileSync(filePath, content + '\n', 'utf-8');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const specPath = process.argv[2] || DEFAULT_SPEC_PATH;

  console.log(`Reading nearcore spec from: ${specPath}`);

  if (!fs.existsSync(specPath)) {
    console.error(`Error: File not found: ${specPath}`);
    process.exit(1);
  }

  const specRaw = fs.readFileSync(specPath, 'utf-8');
  const spec = JSON.parse(specRaw);

  console.log(`Loaded: ${spec.info.title} v${spec.info.version}`);
  console.log(`  ${Object.keys(spec.paths).length} paths, ${Object.keys(spec.components.schemas).length} schemas`);
  console.log();

  // Check for nearcore methods not in our operation map
  const mappedPaths = new Set();
  for (const op of OPERATIONS) {
    if (op.nearcorePath) mappedPaths.add(op.nearcorePath);
  }
  // Query variants are all under /query
  mappedPaths.add('/query');
  // Block/chunk/gas/validators are decomposed
  mappedPaths.add('/block');
  mappedPaths.add('/chunk');
  mappedPaths.add('/gas_price');
  mappedPaths.add('/validators');

  const unmappedPaths = Object.keys(spec.paths).filter(p =>
    !mappedPaths.has(p) && !DEPRECATED_METHODS.includes(p)
  );
  if (unmappedPaths.length > 0) {
    console.log('Unmapped nearcore paths (not in operation map):');
    for (const p of unmappedPaths) {
      const desc = spec.paths[p]?.post?.description?.slice(0, 60) || '';
      console.log(`  ${p}: ${desc}`);
    }
    console.log();
  }

  // Report deprecated methods being skipped
  const presentDeprecated = DEPRECATED_METHODS.filter(p => spec.paths[p]);
  if (presentDeprecated.length > 0) {
    console.log('Skipping deprecated methods:');
    for (const p of presentDeprecated) {
      console.log(`  ${p}`);
    }
    console.log();
  }

  // Process each operation
  let created = 0, updated = 0, unchanged = 0, skipped = 0;

  for (const op of OPERATIONS) {
    const filePath = path.join(RPCS_DIR, op.file);
    const existing = readExistingYaml(filePath);

    // Custom operations: leave untouched
    if (op.type === 'custom') {
      if (existing) {
        console.log(`  SKIP (custom) ${op.file}${op.note ? ` — ${op.note}` : ''}`);
        skipped++;
      } else {
        console.log(`  WARN: Custom operation ${op.file} has no existing file`);
      }
      continue;
    }

    const doc = buildOperationYaml(spec, op, existing);
    const yamlStr = toYaml(doc) + '\n';

    if (existing) {
      // Check if content changed
      const existingContent = fs.readFileSync(filePath, 'utf-8');
      if (existingContent.trim() === yamlStr.trim()) {
        console.log(`  UNCHANGED ${op.file}`);
        unchanged++;
      } else {
        writeYamlFile(filePath, doc);
        console.log(`  UPDATED   ${op.file}`);
        updated++;
      }
    } else {
      writeYamlFile(filePath, doc);
      console.log(`  CREATED   ${op.file}`);
      created++;
    }
  }

  console.log();

  // Regenerate aggregate openapi.yaml
  const aggregateContent = generateAggregateYaml(OPERATIONS);
  const aggregatePath = path.join(RPCS_DIR, 'openapi.yaml');
  fs.writeFileSync(aggregatePath, aggregateContent + '\n', 'utf-8');
  console.log('Regenerated rpcs/openapi.yaml');

  const nearcoreSource = writeGeneratedNearcoreSourceJson(specPath);
  console.log('Regenerated shared/generatedNearcoreSource.json');
  if (nearcoreSource.tag) {
    const tagNote = nearcoreSource.tagSource === 'nearest' ? ' (nearest reachable tag)' : '';
    console.log(`  nearcore tag: ${nearcoreSource.tag}${tagNote}`);
  }

  console.log();
  console.log('Summary:');
  console.log(`  Created:   ${created}`);
  console.log(`  Updated:   ${updated}`);
  console.log(`  Unchanged: ${unchanged}`);
  console.log(`  Skipped:   ${skipped} (custom, not in nearcore)`);

  // Description-source warnings (Track A instrumentation)
  if (DESCRIPTION_WARNINGS.length > 0) {
    console.log();
    console.log('Description-source warnings:');
    const byKind = DESCRIPTION_WARNINGS.reduce((acc, w) => {
      (acc[w.kind] = acc[w.kind] || []).push(w);
      return acc;
    }, {});
    for (const [kind, items] of Object.entries(byKind)) {
      console.log(`  [${kind}] ${items.length}`);
      for (const w of items) {
        console.log(`    - ${w.operationId} (${w.file}): ${w.message}`);
      }
    }
  }
}

main();
