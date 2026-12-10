import { createHash } from 'node:crypto';
import { addMoney } from '../packages/shared/src/money.ts';

/** WHY: one password is printed for every dev login. It is long enough for the sign-in policy and it is not a real credential. */
export const DEV_PASSWORD = 'dev-fuel-slip';

export const DEV_DRIVER_COUNT = 12;
export const DEV_VEHICLE_COUNT = 10;
export const DEV_SLIP_COUNT = 300;
export const DEV_VERIFIED_COUNT = 12;
export const DEV_QUERIED_COUNT = 8;

const MIN_AMOUNT_CENTS = 15_000n;
const AMOUNT_SPAN = 135_001;
const DAY_MS = 24 * 60 * 60 * 1000;
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const PETROL_CENTS_PER_LITRE = 2_349n;
const DIESEL_CENTS_PER_LITRE = 2_215n;

export type DevRole = 'admin' | 'finance' | 'driver';
export type DevFuel = 'petrol' | 'diesel';
export type DevStatus = 'submitted' | 'verified' | 'queried';

export type DevUserPlan = {
  name: string;
  email: string;
  role: DevRole;
};

export type DevVehiclePlan = {
  registration: string;
  description: string;
};

export type DevSlipPlan = {
  driverIndex: number;
  vehicleIndex: number;
  fuelType: DevFuel;
  amount: string;
  litres: string;
  slipAt: Date;
  status: DevStatus;
  photoKey: string;
  photoChecksum: string;
  photoBytes: number;
  idempotencyKey: string;
  slipNumber: string;
};

export type DevCreditPlan = {
  type: 'balance' | 'top_up';
  amount: string;
  effectiveFrom: string;
  note: string;
};

export type DevLogin = {
  email: string;
  role: DevRole;
};

export type DevPlan = {
  password: string;
  users: DevUserPlan[];
  vehicles: DevVehiclePlan[];
  slips: DevSlipPlan[];
  credits: DevCreditPlan[];
};

/**
 * WHY: NUMERIC wants a decimal string. The digits are taken from integer cents so a value
 * such as 15050 cents becomes 150.50 exactly. Number.toFixed would be the floating-point
 * path the money rules forbid.
 */
export function centsToDecimal(cents: bigint): string {
  if (cents < 0n) {
    throw new Error('Seed amounts are positive.');
  }
  const whole = cents / 100n;
  const fraction = (cents % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${fraction}`;
}

/**
 * WHY: litres are stored to two decimal places and derived from the cent amount and a
 * whole-cent pump price. Integer division keeps that quantity off JavaScript floats.
 * A zero result would fail the positive-litres check, so the prices stay near real
 * pump prices where R150 is still several litres.
 */
export function litresFromCents(amountCents: bigint, priceCentsPerLitre: bigint): string {
  const hundredths = (amountCents * 100n) / priceCentsPerLitre;
  if (hundredths <= 0n) {
    throw new Error('Seed litres must be positive.');
  }
  return centsToDecimal(hundredths);
}

/**
 * WHY: slip_at is an absolute instant, and the business day is that instant in
 * Johannesburg. The wall clock is built from UTC+2, which does not observe daylight
 * saving, so 09:30 SAST is stored as 07:30 UTC and the trigger files it on that morning.
 */
function sastDateTime(now: Date, daysAgo: number, hour: number, minute: number): Date {
  const sast = new Date(now.getTime() + SAST_OFFSET_MS);
  return new Date(
    Date.UTC(
      sast.getUTCFullYear(),
      sast.getUTCMonth(),
      sast.getUTCDate() - daysAgo,
      hour - 2,
      minute,
      0,
    ),
  );
}

/**
 * WHY: a daytime hour later today is still in the future when the seed runs in the
 * morning. Moving that instant back one day keeps the South African clock time and stays
 * inside the 90-day window. Twenty-four hours is exact because this zone has no daylight saving.
 */
function pastSastDateTime(now: Date, daysAgo: number, hour: number, minute: number): Date {
  const slipAt = sastDateTime(now, daysAgo, hour, minute);
  if (slipAt.getTime() <= now.getTime()) {
    return slipAt;
  }
  return new Date(slipAt.getTime() - DAY_MS);
}

/**
 * WHY: credit effective_from is a calendar date in Johannesburg, not a UTC date. Near
 * midnight UTC the two dates differ, and the credit would start a day early or late.
 */
function sastDate(now: Date, daysAgo: number): string {
  const sast = new Date(now.getTime() + SAST_OFFSET_MS);
  const day = new Date(
    Date.UTC(sast.getUTCFullYear(), sast.getUTCMonth(), sast.getUTCDate() - daysAgo),
  );
  const year = day.getUTCFullYear().toString();
  const month = String(day.getUTCMonth() + 1).padStart(2, '0');
  const date = String(day.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${date}`;
}

function statusFor(index: number): DevStatus {
  if (index < DEV_VERIFIED_COUNT) {
    return 'verified';
  }
  if (index < DEV_VERIFIED_COUNT + DEV_QUERIED_COUNT) {
    return 'queried';
  }
  return 'submitted';
}

/**
 * WHY: the amount has to be repeatable in tests and still look mixed across the slips.
 * An integer mixer stays inside R150.00 to R1500.00. Math.random() would be a float,
 * and the cent it produced would not be exact.
 */
function amountCents(index: number): bigint {
  const offset = BigInt((index * 7919) % AMOUNT_SPAN);
  return addMoney(MIN_AMOUNT_CENTS, offset);
}

function slipUuid(index: number): string {
  const tail = index.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${tail}`;
}

function photoChecksum(photoKey: string): string {
  return createHash('sha256').update(photoKey).digest('hex');
}

function devUsers(): DevUserPlan[] {
  const users: DevUserPlan[] = [
    { name: 'Dev Admin', email: 'admin@dev.example', role: 'admin' },
    { name: 'Dev Finance One', email: 'finance.one@dev.example', role: 'finance' },
    { name: 'Dev Finance Two', email: 'finance.two@dev.example', role: 'finance' },
  ];
  for (let index = 1; index <= DEV_DRIVER_COUNT; index += 1) {
    const number = String(index).padStart(2, '0');
    users.push({
      name: `Dev Driver ${number}`,
      email: `driver${number}@dev.example`,
      role: 'driver',
    });
  }
  return users;
}

function devVehicles(): DevVehiclePlan[] {
  return [
    { registration: 'CA 123-456', description: 'Cape Town bakkie' },
    { registration: 'CA 234-567', description: 'Cape Town van' },
    { registration: 'CA 345-678', description: 'Cape Town crew cab' },
    { registration: 'CY 456-789', description: 'Wynberg bakkie' },
    { registration: 'CF 567-890', description: 'Kuils River van' },
    { registration: 'CJ 678-901', description: 'Paarl bakkie' },
    { registration: 'ND 789-012', description: 'Durban bakkie' },
    { registration: 'NP 890-123', description: 'Pietermaritzburg van' },
    { registration: 'CAA 112-345', description: 'Bellville bakkie' },
    { registration: 'ND 901-234', description: 'Durban van' },
  ];
}

/**
 * WHY: the development set is a pure function of the clock. Tests can pin the counts,
 * the amount range and the 90-day window without a database, and the insert uses the
 * same rows the test already checked.
 */
export function buildDevPlan(now: Date): DevPlan {
  const slips: DevSlipPlan[] = [];
  for (let index = 0; index < DEV_SLIP_COUNT; index += 1) {
    const fuelType: DevFuel = index % 2 === 0 ? 'petrol' : 'diesel';
    const cents = amountCents(index);
    const price = fuelType === 'petrol' ? PETROL_CENTS_PER_LITRE : DIESEL_CENTS_PER_LITRE;
    const photoKey = `dev/slips/${String(index + 1).padStart(4, '0')}.jpg`;
    slips.push({
      driverIndex: index % DEV_DRIVER_COUNT,
      vehicleIndex: index % DEV_VEHICLE_COUNT,
      fuelType,
      amount: centsToDecimal(cents),
      litres: litresFromCents(cents, price),
      slipAt: pastSastDateTime(now, index % 90, 7 + (index % 10), (index * 7) % 60),
      status: statusFor(index),
      photoKey,
      photoChecksum: photoChecksum(photoKey),
      photoBytes: 80_000 + index,
      idempotencyKey: slipUuid(index),
      slipNumber: `DEV-${String(index + 1).padStart(4, '0')}`,
    });
  }

  const credits: DevCreditPlan[] = [
    {
      type: 'balance',
      amount: centsToDecimal(5_000_000n),
      effectiveFrom: sastDate(now, 90),
      note: 'Dev opening balance',
    },
    {
      type: 'top_up',
      amount: centsToDecimal(1_500_000n),
      effectiveFrom: sastDate(now, 45),
      note: 'Dev top-up',
    },
    {
      type: 'top_up',
      amount: centsToDecimal(800_000n),
      effectiveFrom: sastDate(now, 10),
      note: 'Dev top-up',
    },
  ];

  return {
    password: DEV_PASSWORD,
    users: devUsers(),
    vehicles: devVehicles(),
    slips,
    credits,
  };
}

/**
 * WHY: the command has to show which emails to type and the one shared password.
 * Building that text here keeps it out of the database log. A test can read it
 * without starting Postgres. Application logs still must not record these addresses.
 */
export function formatDevSeedOutput(logins: readonly DevLogin[], password: string): string {
  const lines = [
    'Dev seed is ready.',
    `Shared password: ${password}`,
    ...logins.map((login) => `${login.email} (${login.role})`),
  ];
  return `${lines.join('\n')}\n`;
}
