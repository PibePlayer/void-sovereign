import { describe, expect, it } from 'vitest';
import {
  getRecommendedDefaultQuality,
  getRecommendedPixelRatioCap,
  isMobileOrTouchDevice,
} from '../src/core/mobile';

describe('mobile compatibility helpers', () => {
  it('safely returns desktop defaults in non-browser Node/Vitest environment', () => {
    expect(isMobileOrTouchDevice()).toBe(false);
    expect(getRecommendedDefaultQuality()).toBe('ultra');
  });

  it('caps devicePixelRatio more conservatively on mobile GPUs than desktop', () => {
    expect(getRecommendedPixelRatioCap('low', true)).toBe(1.0);
    expect(getRecommendedPixelRatioCap('medium', true)).toBe(1.25);
    expect(getRecommendedPixelRatioCap('ultra', true)).toBe(1.5);

    expect(getRecommendedPixelRatioCap('low', false)).toBe(1.0);
    expect(getRecommendedPixelRatioCap('medium', false)).toBe(1.5);
    expect(getRecommendedPixelRatioCap('ultra', false)).toBe(2.0);
  });
});
