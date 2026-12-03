// @vitest-environment jsdom
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';

// 告知 React 测试环境支持 act（vitest 的 jsdom 环境不会自动设置）
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 真实 React DOM 交互测试（jsdom）：
 * 通过点击实际按钮/断点槽驱动 App → Studio → 引擎的完整接线，
 * 验证首屏渲染、单步寄存器变化、连续运行到 HALT、断点命中与一次性绕过。
 * Canvas 2D 在 jsdom 中不可用，将 getContext 桩为 null（组件会安全跳过绘制）。
 */

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function installBrowserShims(): void {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
  let rafId = 0;
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  (globalThis as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
    const id = ++rafId;
    const t = setTimeout(() => {
      timers.delete(id);
      cb(performance.now());
    }, 0);
    timers.set(id, t);
    return id;
  };
  (globalThis as unknown as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = (id) => {
    const t = timers.get(id);
    if (t) clearTimeout(t);
    else clearTimeout(id);
    timers.delete(id);
  };
  HTMLCanvasElement.prototype.getContext = function getContextStub() {
    return null;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
  installBrowserShims();
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
});

async function flush(ms = 80): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function normalized(text: string): string {
  return text.replace(/\s+/g, '');
}

function findButton(text: string): HTMLButtonElement {
  const wanted = normalized(text);
  const buttons = Array.from(document.querySelectorAll('button'));
  const found = buttons.find((b) => normalized(b.textContent ?? '').includes(wanted));
  if (!found) {
    throw new Error(`未找到按钮「${text}」；当前按钮：${buttons.map((b) => (b.textContent ?? '').trim()).join(' | ')}`);
  }
  return found as HTMLButtonElement;
}

function clickButton(text: string): void {
  act(() => {
    findButton(text).click();
  });
}

async function renderApp(): Promise<void> {
  await act(async () => {
    root!.render(createElement(App));
  });
  await flush(30);
}

describe('App DOM 交互（默认回绕程序）', () => {
  it('首屏就绪：四个寄存器为 0000，暂停横幅显示就绪', async () => {
    await renderApp();
    expect(document.body.textContent).toContain('已装载 · 就绪');
    const hexes = Array.from(document.querySelectorAll('.reg-hex')).map((el) => el.textContent);
    expect(hexes).toEqual(['0000', '0000', '0000', '0000']);
    expect(document.body.textContent).toContain('回绕检查（65535+1）');
  });

  it('点击单步：R0 变为 FFFF 并进入单步暂停', async () => {
    await renderApp();
    clickButton('单步');
    await flush(40);
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('FFFF');
    expect(document.body.textContent).toContain('单步暂停');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('1');
  });

  it('继续运行到 HALT：回绕后 R0=0000，步数 5，横幅为 HALT', async () => {
    await renderApp();
    clickButton('单步');
    await flush(40);
    clickButton('继续运行'); // 单步暂停后按钮文案为“继续运行”
    await flush(400); // 默认 20ms/步，剩余 4 条约 60ms
    expect(document.body.textContent).toContain('HALT · 程序正常停止');
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('0000');
    expect(document.querySelectorAll('.reg-hex')[1].textContent).toBe('0001');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('5');
    // HALT 后运行/单步按钮禁用
    expect(findButton('连续运行').disabled).toBe(true);
  });

  it('断点槽点击 → 运行在第 5 行 ADD 前命中 → 继续绕过一次后跑到 HALT', async () => {
    await renderApp();
    const bpBtn = document.querySelector<HTMLButtonElement>('button[aria-label="第 5 行断点切换"]');
    expect(bpBtn).not.toBeNull();
    act(() => bpBtn!.click());
    await flush(30);
    expect(bpBtn!.classList.contains('is-bp')).toBe(true);
    // 断点面板徽标出现
    expect(document.body.textContent).toContain('断点');

    clickButton('连续运行'); // 就绪态文案
    await flush(400); // 前两条 MOV 各 20ms，随后在 ADD（第 5 行）前暂停
    expect(document.body.textContent).toContain('断点命中');
    expect(document.body.textContent).toContain('第 5 行');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('2');
    // 断点目标 ADD 尚未执行：R0 仍为 FFFF、R1=0001
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('FFFF');
    expect(document.querySelectorAll('.reg-hex')[1].textContent).toBe('0001');

    clickButton('绕过本次断点'); // 断点暂停后的 Continue 文案
    await flush(500);
    expect(document.body.textContent).toContain('HALT · 程序正常停止');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('5');
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('0000');
  });

  it('装载错误程序：错误行出现且不改变当前程序；点击错误可定位', async () => {
    await renderApp();
    // 选择“错误示例”预设会自动装载并产生行号错误
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="选择内置程序"]');
    expect(select).not.toBeNull();
    await act(async () => {
      select!.value = 'error-demo';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(60);
    expect(document.body.textContent).toContain('第 2 行');
    expect(document.body.textContent).toContain('70000');
    // 当前已装载程序仍是回绕程序（身份徽标），失败装载没有改变执行态
    expect(document.querySelector('.identity-name')?.textContent).toContain('回绕检查');
  });
});

describe('App DOM 交互 · 有界输入测试台', () => {
  it('场景 A：一键载入回绕分支 → 双引擎一致、两边可达、失败见证可重新装载为调试初态', async () => {
    await renderApp();
    clickButton('有界输入测试台');
    await flush(40);

    // 载入题目指定场景（同时把预设与编辑器草稿切到分支回绕程序）
    clickButton('载入场景：题目指定 · 回绕分支');
    await flush(60);
    expect(document.querySelector('.identity-name')?.textContent).toContain('分支回绕');

    clickButton('运行有界测试台');
    await flush(300);

    const text = document.body.textContent ?? '';
    // 双路等价徽标
    expect(text).toContain('覆盖与断言结果完全一致');
    // 两条边都有覆盖结论
    expect(text).toContain('真边 · 非零跳转');
    expect(text).toContain('假边 · 为零顺序');
    // 代表输入分别是 R0=0 与 R0=65535
    expect(text).toContain('R0=0（0x0000）');
    expect(text).toContain('R0=65535（0xFFFF）');
    // 断言 mem[7]==1 有 1 组失败（R0=65535 回绕走错零路）
    const failChip = document.querySelector<HTMLButtonElement>('.tb-input-chip.is-fail');
    expect(failChip).not.toBeNull();
    expect(failChip?.textContent).toContain('R0=65535');

    // 打开失败见证：参考机核对通过，逐步见证含回绕 JNZ 假边
    act(() => failChip!.click());
    await flush(60);
    expect(document.body.textContent).toContain('父任务参考机重跑核对通过');
    expect(document.body.textContent).toContain('假边顺序 · 判断值 0');

    // 把该见证重新装载为新调试初态：手工寄存器 R0 变为 FFFF，步数清零
    clickButton('重新装载该见证为新调试初态');
    await flush(80);
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('FFFF');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('0');
    expect(document.body.textContent).toContain('已按见证重新装载');
  });

  it('场景 B：双寄存器小域 + 长前缀 → 6 组输入、符号复用前缀的工作量对比可见', async () => {
    await renderApp();
    clickButton('有界输入测试台');
    await flush(40);

    clickButton('载入场景：双寄存器小域');
    await flush(60);
    clickButton('运行有界测试台');
    await flush(300);

    const text = document.body.textContent ?? '';
    expect(text).toContain('覆盖与断言结果完全一致');
    expect(text).toContain('候选求值 6 次');
    expect(text).toContain('符号转移量约为枚举动态指令的');
    // 仅 (R0=2,R1=1) 走零假边：假边覆盖 1 组
    const falseRow = Array.from(document.querySelectorAll('.tb-cov-row')).find((row) =>
      row.textContent?.includes('假边 · 为零顺序'),
    );
    expect(falseRow?.textContent).toContain('可达 · 1 组输入');
    const trueRow = Array.from(document.querySelectorAll('.tb-cov-row')).find((row) =>
      row.textContent?.includes('真边 · 非零跳转'),
    );
    expect(trueRow?.textContent).toContain('可达 · 5 组输入');
  });

  it('配置非法 N 时显示中文错误且不产生结果', async () => {
    await renderApp();
    clickButton('有界输入测试台');
    await flush(40);
    const nInput = document.querySelector<HTMLInputElement>('.tb-n-field input[type="number"]');
    expect(nInput).not.toBeNull();
    const input = nInput as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '0');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    clickButton('运行有界测试台');
    await flush(120);
    expect(document.body.textContent).toContain('指令预算 N 必须是');
    expect(document.querySelector('.tb-result')).toBeNull();
  });
});
