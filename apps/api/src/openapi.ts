import {
  endpointSamples,
  errorResponseSchema,
  loginRequestSchema,
  noContentSchema,
  type EndpointSample,
} from '@fsms/shared';
import {
  extendZodWithOpenApi,
  OpenApiGeneratorV31,
  OpenAPIRegistry,
  type ResponseConfig,
} from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { metricsRegistry } from './metrics.ts';

extendZodWithOpenApi(z);

const uuidId = z.object({ id: z.string().uuid() }).openapi('UuidId');
const auditId = z.object({ id: z.string().regex(/^\d+$/) }).openapi('AuditEventId');

const changePasswordBody = z
  .object({
    currentPassword: z.string().min(1).max(200),
    newPassword: z.string().min(1).max(200),
  })
  .strict();

const createUserBody = z
  .object({
    name: z.string().min(1).max(200),
    email: z.string().email(),
    phone: z.string().min(1).max(30).nullable().optional(),
    role: z.enum(['driver', 'finance', 'admin']),
  })
  .strict();

const patchUserBody = z
  .object({
    name: z.string().min(1).max(200).optional(),
    phone: z.string().min(1).max(30).nullable().optional(),
    role: z.enum(['driver', 'finance', 'admin']).optional(),
  })
  .strict();

const createVehicleBody = z
  .object({
    registration: z.string().min(1).max(40),
    description: z.string().max(200).nullable().optional(),
  })
  .strict();

const patchVehicleBody = z
  .object({
    registration: z.string().min(1).max(40).optional(),
    description: z.string().max(200).nullable().optional(),
  })
  .strict();

const creditBody = z
  .object({
    type: z.enum(['top_up', 'balance']),
    amount: z.string(),
    effectiveFrom: z.string(),
    note: z.string().max(500).optional(),
  })
  .strict();

const creditVoidBody = z.object({ reason: z.string().min(1).max(500) }).strict();

const statusBody = z
  .object({
    status: z.enum(['verified', 'queried']),
    note: z.string().max(500).optional(),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

const patchSlipBody = z
  .object({
    amount: z.string().optional(),
    fuelType: z.enum(['petrol', 'diesel']).optional(),
    vehicleId: z.string().uuid().nullable().optional(),
    litres: z.string().nullable().optional(),
    slipNumber: z.string().max(40).nullable().optional(),
    slipAt: z.string().optional(),
    reason: z.string().min(5).max(300),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

const voidSlipBody = z
  .object({
    reason: z.string().min(5).max(300),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

const mfaVerifyBody = z.object({ code: z.string() }).strict();
const mfaChallengeBody = z
  .object({
    code: z.string().optional(),
    backupCode: z.string().optional(),
  })
  .strict();
const mfaResetBody = z.object({ userId: z.string().uuid() }).strict();

const slipFormBody = z
  .object({
    amount: z.string(),
    fuelType: z.enum(['petrol', 'diesel']),
    vehicleId: z.string().uuid().optional(),
    litres: z.string().optional(),
    slipNumber: z.string().max(40).optional(),
    idempotencyKey: z.string().uuid(),
    confirmDuplicate: z.string().optional(),
  })
  .strict();

const listQuery = z
  .object({
    limit: z.string().optional(),
    cursor: z.string().optional(),
    q: z.string().optional(),
  })
  .strict();

const CREATED = new Set([
  'POST /api/admin/users',
  'POST /api/admin/vehicles',
  'POST /api/finance/credit',
]);

type RequestShape = {
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
};

const requests: Record<string, RequestShape> = {
  'POST /api/auth/login': { body: loginRequestSchema },
  'POST /api/auth/change-password': { body: changePasswordBody },
  'POST /api/auth/mfa/verify': { body: mfaVerifyBody },
  'POST /api/auth/mfa/challenge': { body: mfaChallengeBody },
  'POST /api/auth/mfa/reset': { body: mfaResetBody },
  'GET /api/admin/users': { query: listQuery },
  'POST /api/admin/users': { body: createUserBody },
  'PATCH /api/admin/users/:id': { params: uuidId, body: patchUserBody },
  'POST /api/admin/users/:id/disable': { params: uuidId },
  'POST /api/admin/users/:id/enable': { params: uuidId },
  'POST /api/admin/users/:id/reset-password': { params: uuidId },
  'POST /api/admin/users/:id/reset-mfa': { params: uuidId },
  'GET /api/admin/vehicles': { query: listQuery.omit({ q: true }) },
  'POST /api/admin/vehicles': { body: createVehicleBody },
  'PATCH /api/admin/vehicles/:id': { params: uuidId, body: patchVehicleBody },
  'POST /api/admin/vehicles/:id/deactivate': { params: uuidId },
  'GET /api/admin/audit/:id': { params: auditId },
  'POST /api/finance/credit': { body: creditBody },
  'POST /api/finance/credit/:id/void': { params: uuidId, body: creditVoidBody },
  'GET /api/finance/slips/:id': { params: uuidId },
  'GET /api/finance/slips/:id/photo-url': { params: uuidId },
  'GET /api/finance/slips/:id/history': { params: uuidId },
  'POST /api/finance/slips/:id/status': { params: uuidId, body: statusBody },
  'PATCH /api/finance/slips/:id': { params: uuidId, body: patchSlipBody },
  'POST /api/finance/slips/:id/void': { params: uuidId, body: voidSlipBody },
  'POST /api/slips': { body: slipFormBody },
  'GET /api/slips/:id': { params: uuidId },
  'GET /api/slips/:id/photo-url': { params: uuidId },
};

const errorResponse: ResponseConfig = {
  description: 'The call was refused or the input was not valid.',
  content: { 'application/json': { schema: errorResponseSchema } },
};

function sampleKey(sample: EndpointSample): string {
  return `${sample.method} ${sample.path}`;
}

function openApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function successStatus(sample: EndpointSample): number {
  if (sample.schema === noContentSchema) {
    return 204;
  }
  if (CREATED.has(sampleKey(sample))) {
    return 201;
  }
  return 200;
}

function successContent(sample: EndpointSample): ResponseConfig {
  if (sample.schema === noContentSchema) {
    return { description: 'No content.' };
  }
  if (sample.path === '/metrics') {
    return {
      description: 'Prometheus text.',
      content: { [metricsRegistry.contentType]: { schema: sample.schema } },
    };
  }
  if (sample.path === '/api/finance/export') {
    return {
      description: 'A csv, xlsx, or pdf export.',
      content: {
        'text/csv': { schema: sample.schema },
        'application/pdf': { schema: sample.schema },
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
          schema: sample.schema,
        },
      },
    };
  }
  const description = successStatus(sample) === 201 ? 'Created.' : 'OK.';
  const body = { description, content: { 'application/json': { schema: sample.schema } } };
  return body;
}

/**
 * WHY: the document is built from the zod schemas the contract samples already parse.
 * A route that is registered in Express and missing here fails the coverage test, so a
 * new handler cannot ship without a schema.
 */
export function buildOpenApiDocument(): ReturnType<OpenApiGeneratorV31['generateDocument']> {
  const registry = new OpenAPIRegistry();
  for (const sample of endpointSamples) {
    const key = sampleKey(sample);
    const requestShape = requests[key];
    const request: {
      params?: z.ZodObject;
      query?: z.ZodObject;
      body?: { content: { 'application/json': { schema: z.ZodType } } };
    } = {};
    if (requestShape?.params) {
      request.params = requestShape.params;
    }
    if (requestShape?.query) {
      request.query = requestShape.query;
    }
    if (requestShape?.body) {
      request.body = { content: { 'application/json': { schema: requestShape.body } } };
    }
    const responses: Record<string, ResponseConfig> = {
      [successStatus(sample)]: successContent(sample),
      default: errorResponse,
    };
    if (key === 'POST /api/slips') {
      responses['200'] = successContent(sample);
      responses['201'] = successContent(sample);
    }
    registry.registerPath({
      method: sample.method.toLowerCase() as 'get' | 'post' | 'patch',
      path: openApiPath(sample.path),
      summary: key,
      request: Object.keys(request).length > 0 ? request : undefined,
      responses,
    });
  }
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: { title: 'Fuel Slip Management', version: '0.0.0' },
    servers: [{ url: 'http://localhost:3000' }],
  });
}

let cached: ReturnType<typeof buildOpenApiDocument> | undefined;

export function openApiDocument(): ReturnType<typeof buildOpenApiDocument> {
  cached ??= buildOpenApiDocument();
  return cached;
}

export type ListedOperation = { method: string; path: string };

/**
 * WHY: Express records the path with a colon and the document uses braces. Comparing the
 * rewritten path is what makes a forgotten route fail the test instead of looking present.
 */
export function routesMissingFromDocument(
  routes: readonly ListedOperation[],
  document: { paths?: Record<string, Partial<Record<string, unknown>>> },
): string[] {
  const missing: string[] = [];
  for (const entry of routes) {
    const method = entry.method.toLowerCase();
    const path = openApiPath(entry.path);
    const item = document.paths?.[path];
    if (item?.[method] === undefined) {
      missing.push(`${entry.method} ${entry.path}`);
    }
  }
  return missing;
}
