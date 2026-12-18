import { describe, expect, it } from 'vitest';
import { isProductionRuntime } from './runtime-env';

/**
 * 运行时生产判定单测（P2-1 / P2-18 收口）。
 *
 * 鉴权与错误响应脱敏共用同一判定：任一环境变量为 production、两者均未设置、
 * 空串或未知值时都按生产 fail-closed；只有显式 development/test 才放行非生产路径。
 */
describe('isProductionRuntime', () => {
  it('任一变量为 production 时按生产处理', () => {
    expect(isProductionRuntime({ NEXTJS_ENV: 'production' })).toBe(true);
    expect(isProductionRuntime({ NODE_ENV: 'production' })).toBe(true);
    expect(isProductionRuntime({ NEXTJS_ENV: 'development', NODE_ENV: 'production' })).toBe(true);
    expect(isProductionRuntime({ NEXTJS_ENV: 'production', NODE_ENV: 'test' })).toBe(true);
  });

  it('两者均未设置、空串或空白时按生产 fail-closed', () => {
    expect(isProductionRuntime({})).toBe(true);
    expect(isProductionRuntime({ NEXTJS_ENV: '', NODE_ENV: '' })).toBe(true);
    expect(isProductionRuntime({ NEXTJS_ENV: '   ' })).toBe(true);
  });

  it('未知值保守按生产处理', () => {
    expect(isProductionRuntime({ NEXTJS_ENV: 'staging' })).toBe(true);
    expect(isProductionRuntime({ NEXTJS_ENV: 'development', NODE_ENV: 'unknown' })).toBe(true);
  });

  it('仅显式 development/test 视为非生产', () => {
    expect(isProductionRuntime({ NODE_ENV: 'development' })).toBe(false);
    expect(isProductionRuntime({ NODE_ENV: 'test' })).toBe(false);
    expect(isProductionRuntime({ NEXTJS_ENV: 'development' })).toBe(false);
    expect(isProductionRuntime({ NEXTJS_ENV: 'test', NODE_ENV: 'development' })).toBe(false);
    expect(isProductionRuntime({ NEXTJS_ENV: '', NODE_ENV: 'test' })).toBe(false);
  });
});
