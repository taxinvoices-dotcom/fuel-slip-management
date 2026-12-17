import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generateOneTimePassword } from '../src/modules/admin/password.ts';
import { checkPasswordPolicy } from '../src/modules/auth/password.ts';
import {
  blockAdminRemoval,
  canonicalRegistration,
  decodeRegistrationCursor,
  encodeRegistrationCursor,
  likePattern,
  registrationIsValid,
} from '../src/modules/admin/rules.ts';

const admin = {
  actorId: 'admin-a',
  targetId: 'admin-a',
  targetRole: 'admin' as const,
  targetIsActive: true,
};

describe('admin removal rules', () => {
  it('blocks the sole active admin before it blocks a self change', () => {
    assert.equal(blockAdminRemoval({ ...admin, otherActiveAdminCount: 0 }), 'LAST_ADMIN');
  });

  it('blocks an admin from removing their own role while another admin is active', () => {
    assert.equal(blockAdminRemoval({ ...admin, otherActiveAdminCount: 1 }), 'SELF');
  });

  it('allows one admin to disable a different admin', () => {
    assert.equal(
      blockAdminRemoval({ ...admin, targetId: 'admin-b', otherActiveAdminCount: 1 }),
      null,
    );
  });

  it('does not treat a driver as an admin being removed', () => {
    assert.equal(
      blockAdminRemoval({
        ...admin,
        targetRole: 'driver',
        targetId: 'driver-1',
        otherActiveAdminCount: 0,
      }),
      null,
    );
  });
});

describe('vehicle registration', () => {
  it('stores a plate in upper case without spaces', () => {
    assert.equal(canonicalRegistration(' ca 123 gp '), 'CA123GP');
    assert.equal(registrationIsValid('CA123GP'), true);
    assert.equal(registrationIsValid('CA 123'), false);
    assert.equal(registrationIsValid(''), false);
  });

  it('round-trips a plate cursor and rejects a plate that is not canonical', () => {
    const cursor = encodeRegistrationCursor('CA123GP');
    assert.equal(decodeRegistrationCursor(cursor), 'CA123GP');
    assert.equal(decodeRegistrationCursor(encodeRegistrationCursor('CA 123')), null);
  });
});

describe('user search pattern', () => {
  it('escapes wildcard characters', () => {
    assert.equal(likePattern('100%_a\\b'), '%100\\%\\_a\\\\b%');
  });
});

describe('one-time password', () => {
  it('passes the password policy and does not contain the person', () => {
    const identity = { email: 'new.driver@example.com', name: 'New Driver' };
    const first = generateOneTimePassword(identity);
    const second = generateOneTimePassword(identity);
    assert.equal(first.length, 20);
    assert.equal(checkPasswordPolicy(first, identity), null);
    assert.notEqual(first, second);
  });
});
