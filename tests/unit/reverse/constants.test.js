import { describe, it, expect } from 'vitest';
import { LOGICAL_SPEED_LIMITS, computeLogicalTargetSpeed } from '../../../src/reverse/constants.js';

describe('computeLogicalTargetSpeed', () => {
  describe('relative mode with reverseEnabled=true, reverseZeroStop=false (default skip)', () => {
    it.each([
      [0.25, -0.25, -0.25],
      [0.1, -0.1, -0.1],
      [0.07, -0.1, -0.07],
      [0.5, -0.45, -0.07],
      [-0.25, 0.25, 0.25],
      [-0.1, 0.1, 0.1],
      [-0.07, 0.1, 0.07],
      [-0.5, 0.45, 0.07],
      [1.2, -0.5, 1.0], // snap +1.0 going down
      [0.8, 0.5, 1.0], // snap +1.0 going up
      [-1.2, 0.5, -1.0], // snap -1.0 going up
      [-0.8, -0.5, -1.0], // snap -1.0 going down
      [0.05, 0.1, 0.1], // preserves upstream < 0.1 -> 0.0 upward base
      [-15.5, -1.0, LOGICAL_SPEED_LIMITS.MIN], // clamp -16
      [15.5, 1.0, LOGICAL_SPEED_LIMITS.MAX], // clamp +16
    ])('current=%o delta=%o -> %o', (current, delta, expected) => {
      expect(computeLogicalTargetSpeed(current, delta, { relative: true })).toBe(expected);
    });
  });

  describe('relative mode with reverseZeroStop=true', () => {
    it('stops at 0.00 when crossing zero in either direction', () => {
      expect(computeLogicalTargetSpeed(0.1, -0.1, { relative: true, reverseZeroStop: true })).toBe(
        0
      );
      expect(computeLogicalTargetSpeed(0.07, -0.1, { relative: true, reverseZeroStop: true })).toBe(
        0
      );
      expect(computeLogicalTargetSpeed(-0.1, 0.1, { relative: true, reverseZeroStop: true })).toBe(
        0
      );
    });

    it('steps away from 0.00 cleanly in either direction', () => {
      expect(computeLogicalTargetSpeed(0, -0.1, { relative: true, reverseZeroStop: true })).toBe(
        -0.1
      );
      expect(computeLogicalTargetSpeed(0, 0.25, { relative: true, reverseZeroStop: true })).toBe(
        0.25
      );
      expect(computeLogicalTargetSpeed(0, 0, { relative: true, reverseZeroStop: true })).toBe(0);
    });
  });

  describe('absolute mode', () => {
    it('clamps negative and positive speeds symmetrically', () => {
      expect(computeLogicalTargetSpeed(1, -1)).toBe(-1);
      expect(computeLogicalTargetSpeed(1, -25)).toBe(-16);
      expect(computeLogicalTargetSpeed(1, 25)).toBe(16);
      expect(computeLogicalTargetSpeed(1, -0.02)).toBe(-0.07);
      expect(computeLogicalTargetSpeed(1, 0.02)).toBe(0.07);
      expect(computeLogicalTargetSpeed(1, 0, { reverseZeroStop: true })).toBe(0);
      expect(computeLogicalTargetSpeed(1, 0, { reverseZeroStop: false })).toBe(0.07);
      expect(Object.is(computeLogicalTargetSpeed(1, -0, { reverseZeroStop: true }), 0)).toBe(true);
    });
  });

  describe('reverseEnabled=false parity', () => {
    it('clamps strictly to [0.07, 16]', () => {
      expect(computeLogicalTargetSpeed(0.07, -0.1, { relative: true, reverseEnabled: false })).toBe(
        0.07
      );
      expect(computeLogicalTargetSpeed(1, -2, { relative: false, reverseEnabled: false })).toBe(
        0.07
      );
      expect(computeLogicalTargetSpeed(0.05, 0.1, { relative: true, reverseEnabled: false })).toBe(
        0.1
      );
    });
  });
});
