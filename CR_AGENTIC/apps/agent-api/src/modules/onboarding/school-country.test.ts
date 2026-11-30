import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveDiscoveryCountry } from './school-country';

describe('resolveDiscoveryCountry', () => {
  it('prefers the client value', () => {
    assert.equal(resolveDiscoveryCountry('Ghana', { country: 'Nigeria' }, { signupCountry: 'GH' }), 'Ghana');
  });
  it('falls back to the university row, including the { success, data } envelope', () => {
    assert.equal(resolveDiscoveryCountry(undefined, { success: true, data: { country: 'Turkiye' } }), 'Turkiye');
  });
  it('falls back to the student profile for a free-typed school (signupCountry ISO-2)', () => {
    assert.equal(resolveDiscoveryCountry(' ', undefined, { country: null, signupCountry: 'GH' }), 'GH');
    assert.equal(resolveDiscoveryCountry(undefined, null, { country: 'Ghana', signupCountry: 'NG' }), 'Ghana');
  });
  it('returns undefined when nothing is known', () => {
    assert.equal(resolveDiscoveryCountry(undefined, undefined, undefined), undefined);
  });
});
