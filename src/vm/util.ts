/** 小工具：哈希、十六进制格式化、异步让出、整数钳制。 */
import { WORD_MASK } from './types';

/** FNV-1a 32 位哈希，输出 8 位十六进制；用于程序身份/源码指纹（同步、确定性）。 */
export function fnv1aHex(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function regName(index: number): string {
  return `R${index}`;
}

/** 16 位值的 4 位大写十六进制，如 0 -> "0000"，65535 -> "FFFF"。 */
export function hex4(value: number): string {
  return (value & WORD_MASK).toString(16).toUpperCase().padStart(4, '0');
}

/** 地址/字节风格的 2 位十六进制。 */
export function hex2(value: number): string {
  return (value & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 让出主线程一帧，保证 UI 有机会刷新、循环可被取消检查打断。 */
export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  const n = Math.floor(value);
  return Math.max(min, Math.min(max, n));
}

/** 浏览器/Node 22 均可用的随机 id。 */
export function newId(prefix = 'id'): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') {
    return `${prefix}_${c.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e9).toString(36)}`;
}
