import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from './App';

/**
 * 组件树组装冒烟（SSR，不触发 effect/Canvas 绘制）：
 * 捕获 JSX/导入/控制器接线层面的错误，并确认关键教学区域与内置程序出现在首屏。
 */
describe('App 组装冒烟', () => {
  it('静态渲染包含标题、控制、寄存器/内存/存档等关键区域与默认预设', () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('汇编教学调试台');
    expect(html).toContain('装载');
    expect(html).toContain('单步');
    expect(html).toContain('连续运行');
    expect(html).toContain('重置');
    expect(html).toContain('寄存器');
    expect(html).toContain('数据内存');
    expect(html).toContain('指令解释');
    expect(html).toContain('执行日志');
    expect(html).toContain('断点');
    expect(html).toContain('IndexedDB');
    expect(html).toContain('解码 vs 块编译');
    expect(html).toContain('回绕检查（65535+1）');
    expect(html).toContain('热循环基准（计数+累加+写内存）');
    // 默认装载的程序身份徽标
    expect(html).toContain('prog-');
  });
});
