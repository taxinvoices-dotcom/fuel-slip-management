import { z } from 'zod';
import { FUEL_TYPES, SLIP_STATUSES, USER_ROLES } from './types.ts';

const id = z.string().min(1);
const text = z.string();
const money = z.string();
const instant = z.string();
const day = z.string();

/**
 * WHY: the browser and the OpenAPI document read this same profile. A hand-written type in
 * the web app would accept a role the server never sends.
 */
export const authProfileSchema = z.object({
  id,
  name: text,
  role: z.enum(USER_ROLES),
  mustChangePassword: z.boolean(),
  mfaRequired: z.boolean(),
  mfaEnrolled: z.boolean(),
});

export type AuthProfile = z.infer<typeof authProfileSchema>;

export const errorResponseSchema = z
  .object({
    error: z
      .object({
        code: text,
        message: text,
        requestId: text,
      })
      .passthrough(),
  })
  .passthrough();

export const healthSchema = z.object({ status: z.literal('ok') });

export const noContentSchema = z.undefined();

export const metricsSchema = z.string().min(1);

export const mfaSetupSchema = z.object({
  otpauthUrl: text,
  qrCode: text,
});

export const backupCodesSchema = z.object({
  backupCodes: z.array(text),
});

export const okSchema = z.object({ ok: z.literal(true) });

const managedUserSchema = z.object({
  id,
  name: text,
  email: text,
  phone: text.nullable(),
  role: z.enum(USER_ROLES),
  isActive: z.boolean(),
  mustChangePassword: z.boolean(),
  totpEnabled: z.boolean(),
});

export const userPageSchema = z.object({
  users: z.array(managedUserSchema),
  nextCursor: text.nullable(),
});

export const createdUserSchema = z.object({
  user: managedUserSchema,
  password: text,
});

export const patchedUserSchema = z.object({ user: managedUserSchema });

export const resetPasswordSchema = z.object({ password: text });

const managedVehicleSchema = z.object({
  id,
  registration: text,
  description: text.nullable(),
  isActive: z.boolean(),
});

export const vehiclePageSchema = z.object({
  vehicles: z.array(managedVehicleSchema),
  nextCursor: text.nullable(),
});

export const vehicleBodySchema = z.object({ vehicle: managedVehicleSchema });

export const activeVehiclesSchema = z.object({
  vehicles: z.array(z.object({ id, registration: text })),
  nextCursor: text.nullable(),
});

const auditEventSchema = z
  .object({
    id: text,
    at: instant,
    actorId: id.nullable(),
    actorName: text.nullable(),
    actorRole: text.nullable(),
    action: text,
    entityType: text,
    entityId: text.nullable(),
    reason: text.nullable(),
    requestId: text,
  })
  .passthrough();

export const auditPageSchema = z.object({
  events: z.array(auditEventSchema),
  nextCursor: text.nullable(),
});

export const auditEventBodySchema = z.object({
  event: auditEventSchema.extend({
    before: z.unknown(),
    after: z.unknown(),
  }),
});

export const alertSummarySchema = z.object({ awaitingReview: z.number() });

export const alertMetricsSchema = z.object({
  pending: z.number(),
  oldestPendingAgeSeconds: z.number().nullable(),
  pool: z.object({
    total: z.number(),
    idle: z.number(),
    waiting: z.number(),
  }),
});

export const financeFiltersSchema = z.object({
  drivers: z.array(z.object({ id, name: text })),
  vehicles: z.array(z.object({ id, registration: text })),
});

const totalWindowSchema = z.object({
  from: day,
  to: day,
  label: text,
  amount: money,
  count: z.number(),
  queriedAmount: money,
});

export const totalsSummarySchema = z.object({
  zone: text,
  weekStartsOn: z.number(),
  today: totalWindowSchema,
  week: totalWindowSchema,
  month: totalWindowSchema,
});

export const totalsPeriodSchema = z.object({
  period: z.enum(['day', 'week', 'month']),
  anchor: day,
  from: day,
  to: day,
  label: text,
  groupBy: z.enum(['none', 'fuelType', 'driver', 'vehicle']),
  rows: z.array(
    z.object({
      key: text,
      label: text,
      amount: money,
      count: z.number(),
      queriedAmount: money,
    }),
  ),
});

export const totalsSeriesSchema = z.object({
  granularity: z.enum(['day', 'week', 'month']),
  from: day,
  to: day,
  points: z.array(
    z.object({
      start: day,
      amount: money,
      count: z.number(),
      queriedAmount: money,
    }),
  ),
});

const creditEntrySchema = z.object({
  id,
  type: z.enum(['top_up', 'balance']),
  amount: money,
  effectiveFrom: day,
  note: text.nullable(),
  createdAt: instant,
  voidedAt: instant.nullable(),
});

export const creditEntryBodySchema = creditEntrySchema;

export const creditListSchema = z.object({ entries: z.array(creditEntrySchema) });

export const creditSummarySchema = z.object({
  baselineType: z.enum(['top_up', 'balance', 'none']),
  baselineDate: day.nullable(),
  baselineAmount: money,
  topUpsSinceBaseline: money,
  topUpCount: z.number(),
  slipsSinceBaseline: money,
  slipCount: z.number(),
  remaining: money,
  overdrawn: z.boolean(),
});

export const exportSchema = z.string();

const publicSlipSchema = z.object({
  id,
  amount: money,
  fuelType: z.enum(FUEL_TYPES),
  status: z.enum(SLIP_STATUSES),
  uploadedAt: instant,
  businessDate: day,
});

export const ownSlipPageSchema = z.object({
  slips: z.array(publicSlipSchema.extend({ vehicleRegistration: text.nullable() })),
  nextCursor: text.nullable(),
});

export const driverSlipSchema = publicSlipSchema.extend({
  vehicleRegistration: text.nullable(),
  notes: text.nullable(),
});

export const financeSlipSchema = z.object({
  id,
  amount: money,
  fuelType: z.enum(FUEL_TYPES),
  status: z.enum(SLIP_STATUSES),
  businessDate: day,
  uploadedAt: instant,
  slipAt: instant,
  driverId: id,
  driverName: text,
  vehicleId: id.nullable(),
  vehicleRegistration: text.nullable(),
  litres: money.nullable(),
  slipNumber: text.nullable(),
  notes: text.nullable(),
  voidedAt: instant.nullable(),
  reviewedBy: id.nullable(),
  reviewedAt: instant.nullable(),
  version: z.number(),
});

export const financeSlipPageSchema = z.object({
  slips: z.array(financeSlipSchema),
  nextCursor: text.nullable(),
});

export const photoUrlSchema = z.object({
  url: text,
  expiresInSeconds: z.number(),
});

export const slipHistorySchema = z.object({
  events: z.array(
    z.object({
      at: instant,
      actorName: text.nullable(),
      actorRole: text.nullable(),
      action: text,
      reason: text.nullable(),
      before: z.unknown().nullable(),
      after: z.unknown().nullable(),
    }),
  ),
});

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

const profile = {
  id: USER,
  name: 'Dev Driver 01',
  role: 'driver' as const,
  mustChangePassword: false,
  mfaRequired: false,
  mfaEnrolled: false,
};

const windowSample = {
  from: '2026-12-01',
  to: '2026-12-01',
  label: 'Tue 1 Dec',
  amount: '10.00',
  count: 1,
  queriedAmount: '0.00',
};

const userSample = {
  id: USER,
  name: 'Dev Driver 01',
  email: 'driver01@dev.example',
  phone: null,
  role: 'driver' as const,
  isActive: true,
  mustChangePassword: false,
  totpEnabled: false,
};

const vehicleSample = {
  id: OTHER,
  registration: 'CA 123-456',
  description: 'Bakkie',
  isActive: true,
};

const slipSample = {
  id: OTHER,
  amount: '150.50',
  fuelType: 'diesel' as const,
  status: 'submitted' as const,
  uploadedAt: '2026-12-01T08:00:00.000Z',
  businessDate: '2026-12-01',
};

const financeSlipSample = {
  ...slipSample,
  slipAt: '2026-12-01T06:00:00.000Z',
  driverId: USER,
  driverName: 'Dev Driver 01',
  vehicleId: OTHER,
  vehicleRegistration: 'CA 123-456',
  litres: '40.00',
  slipNumber: 'S-100',
  notes: null,
  voidedAt: null,
  reviewedBy: null,
  reviewedAt: null,
  version: 1,
};

const creditSample = {
  id: USER,
  type: 'top_up' as const,
  amount: '1000.00',
  effectiveFrom: '2026-12-01',
  note: 'Depot',
  createdAt: '2026-12-01T08:00:00.000Z',
  voidedAt: null,
};

const auditSample = {
  id: '10',
  at: '2026-12-01T08:00:00.000Z',
  actorId: USER,
  actorName: 'Dev Admin',
  actorRole: 'admin',
  action: 'user_created',
  entityType: 'user',
  entityId: OTHER,
  reason: null,
  requestId: 'req-1',
};

export type EndpointSample = {
  method: string;
  path: string;
  schema: z.ZodType;
  body: unknown;
};

/**
 * WHY: one sample per route is the contract the web wrapper and the OpenAPI document share.
 * A response shape that drifts is caught when this list no longer parses, before a screen reads it.
 */
export const endpointSamples: readonly EndpointSample[] = [
  { method: 'GET', path: '/healthz', schema: healthSchema, body: { status: 'ok' } },
  { method: 'GET', path: '/readyz', schema: healthSchema, body: { status: 'ok' } },
  { method: 'GET', path: '/metrics', schema: metricsSchema, body: '# HELP up\nup 1\n' },
  {
    method: 'GET',
    path: '/api/openapi.json',
    schema: z.object({ openapi: z.string() }).passthrough(),
    body: {
      openapi: '3.1.0',
      info: { title: 'Fuel Slip Management', version: '0.0.0' },
      paths: {},
    },
  },
  { method: 'POST', path: '/api/auth/login', schema: authProfileSchema, body: profile },
  { method: 'POST', path: '/api/auth/logout', schema: noContentSchema, body: undefined },
  { method: 'GET', path: '/api/auth/me', schema: authProfileSchema, body: profile },
  { method: 'POST', path: '/api/auth/change-password', schema: authProfileSchema, body: profile },
  {
    method: 'POST',
    path: '/api/auth/mfa/setup',
    schema: mfaSetupSchema,
    body: { otpauthUrl: 'otpauth://totp/Fuel', qrCode: 'data:image/png;base64,aa' },
  },
  {
    method: 'POST',
    path: '/api/auth/mfa/verify',
    schema: backupCodesSchema,
    body: { backupCodes: ['ABCD2345'] },
  },
  { method: 'POST', path: '/api/auth/mfa/challenge', schema: okSchema, body: { ok: true } },
  { method: 'POST', path: '/api/auth/mfa/reset', schema: noContentSchema, body: undefined },
  {
    method: 'GET',
    path: '/api/admin/users',
    schema: userPageSchema,
    body: { users: [userSample], nextCursor: null },
  },
  {
    method: 'POST',
    path: '/api/admin/users',
    schema: createdUserSchema,
    body: { user: userSample, password: 'one-time-pass' },
  },
  {
    method: 'PATCH',
    path: '/api/admin/users/:id',
    schema: patchedUserSchema,
    body: { user: userSample },
  },
  {
    method: 'POST',
    path: '/api/admin/users/:id/disable',
    schema: noContentSchema,
    body: undefined,
  },
  { method: 'POST', path: '/api/admin/users/:id/enable', schema: noContentSchema, body: undefined },
  {
    method: 'POST',
    path: '/api/admin/users/:id/reset-password',
    schema: resetPasswordSchema,
    body: { password: 'one-time-pass' },
  },
  {
    method: 'POST',
    path: '/api/admin/users/:id/reset-mfa',
    schema: noContentSchema,
    body: undefined,
  },
  {
    method: 'GET',
    path: '/api/admin/vehicles',
    schema: vehiclePageSchema,
    body: { vehicles: [vehicleSample], nextCursor: null },
  },
  {
    method: 'POST',
    path: '/api/admin/vehicles',
    schema: vehicleBodySchema,
    body: { vehicle: vehicleSample },
  },
  {
    method: 'PATCH',
    path: '/api/admin/vehicles/:id',
    schema: vehicleBodySchema,
    body: { vehicle: vehicleSample },
  },
  {
    method: 'POST',
    path: '/api/admin/vehicles/:id/deactivate',
    schema: noContentSchema,
    body: undefined,
  },
  {
    method: 'GET',
    path: '/api/admin/audit',
    schema: auditPageSchema,
    body: { events: [auditSample], nextCursor: null },
  },
  {
    method: 'GET',
    path: '/api/admin/audit/:id',
    schema: auditEventBodySchema,
    body: { event: { ...auditSample, before: null, after: { name: 'Dev' } } },
  },
  {
    method: 'GET',
    path: '/api/vehicles/active',
    schema: activeVehiclesSchema,
    body: { vehicles: [{ id: OTHER, registration: 'CA 123-456' }], nextCursor: null },
  },
  {
    method: 'GET',
    path: '/api/finance/alerts/summary',
    schema: alertSummarySchema,
    body: { awaitingReview: 2 },
  },
  {
    method: 'GET',
    path: '/api/finance/alerts/metrics',
    schema: alertMetricsSchema,
    body: { pending: 0, oldestPendingAgeSeconds: null, pool: { total: 1, idle: 1, waiting: 0 } },
  },
  {
    method: 'GET',
    path: '/api/finance/filters',
    schema: financeFiltersSchema,
    body: {
      drivers: [{ id: USER, name: 'Dev Driver 01' }],
      vehicles: [{ id: OTHER, registration: 'CA 123-456' }],
    },
  },
  {
    method: 'GET',
    path: '/api/finance/totals/summary',
    schema: totalsSummarySchema,
    body: {
      zone: 'Africa/Johannesburg',
      weekStartsOn: 1,
      today: windowSample,
      week: windowSample,
      month: windowSample,
    },
  },
  {
    method: 'GET',
    path: '/api/finance/totals',
    schema: totalsPeriodSchema,
    body: {
      period: 'day',
      anchor: '2026-12-01',
      from: '2026-12-01',
      to: '2026-12-01',
      label: 'Tue 1 Dec',
      groupBy: 'none',
      rows: [{ key: 'all', label: 'All', amount: '10.00', count: 1, queriedAmount: '0.00' }],
    },
  },
  {
    method: 'GET',
    path: '/api/finance/totals/series',
    schema: totalsSeriesSchema,
    body: {
      granularity: 'day',
      from: '2026-12-01',
      to: '2026-12-01',
      points: [{ start: '2026-12-01', amount: '10.00', count: 1, queriedAmount: '0.00' }],
    },
  },
  {
    method: 'POST',
    path: '/api/finance/credit',
    schema: creditEntryBodySchema,
    body: creditSample,
  },
  {
    method: 'GET',
    path: '/api/finance/credit/summary',
    schema: creditSummarySchema,
    body: {
      baselineType: 'balance',
      baselineDate: '2026-12-01',
      baselineAmount: '1000.00',
      topUpsSinceBaseline: '0.00',
      topUpCount: 0,
      slipsSinceBaseline: '10.00',
      slipCount: 1,
      remaining: '990.00',
      overdrawn: false,
    },
  },
  {
    method: 'GET',
    path: '/api/finance/credit',
    schema: creditListSchema,
    body: { entries: [creditSample] },
  },
  {
    method: 'POST',
    path: '/api/finance/credit/:id/void',
    schema: creditEntryBodySchema,
    body: { ...creditSample, voidedAt: '2026-12-02T08:00:00.000Z' },
  },
  { method: 'GET', path: '/api/finance/export', schema: exportSchema, body: 'amount\n10.00\n' },
  {
    method: 'GET',
    path: '/api/finance/slips',
    schema: financeSlipPageSchema,
    body: { slips: [financeSlipSample], nextCursor: null },
  },
  {
    method: 'GET',
    path: '/api/finance/slips/:id/photo-url',
    schema: photoUrlSchema,
    body: { url: 'https://photos.example/slip', expiresInSeconds: 60 },
  },
  {
    method: 'GET',
    path: '/api/finance/slips/:id/history',
    schema: slipHistorySchema,
    body: {
      events: [
        {
          at: '2026-12-01T08:00:00.000Z',
          actorName: 'Dev Finance',
          actorRole: 'finance',
          action: 'slip_status_changed',
          reason: null,
          before: null,
          after: { status: 'verified' },
        },
      ],
    },
  },
  {
    method: 'GET',
    path: '/api/finance/slips/:id',
    schema: financeSlipSchema,
    body: financeSlipSample,
  },
  {
    method: 'POST',
    path: '/api/finance/slips/:id/status',
    schema: financeSlipSchema,
    body: financeSlipSample,
  },
  {
    method: 'PATCH',
    path: '/api/finance/slips/:id',
    schema: financeSlipSchema,
    body: financeSlipSample,
  },
  {
    method: 'POST',
    path: '/api/finance/slips/:id/void',
    schema: financeSlipSchema,
    body: financeSlipSample,
  },
  { method: 'POST', path: '/api/slips', schema: publicSlipSchema, body: slipSample },
  {
    method: 'GET',
    path: '/api/slips/mine',
    schema: ownSlipPageSchema,
    body: { slips: [{ ...slipSample, vehicleRegistration: 'CA 123-456' }], nextCursor: null },
  },
  {
    method: 'GET',
    path: '/api/slips/:id/photo-url',
    schema: photoUrlSchema,
    body: { url: 'https://photos.example/slip', expiresInSeconds: 60 },
  },
  {
    method: 'GET',
    path: '/api/slips/:id',
    schema: driverSlipSchema,
    body: { ...slipSample, vehicleRegistration: 'CA 123-456', notes: null },
  },
];
