/**
 * 自带的虚构教学程序（全部为合法汇编；错误示例单独给出）。
 * 这些程序只在本虚拟机中运行，不涉及任何本机机器码。
 */

export interface Preset {
  id: string;
  name: string;
  tag: string;
  description: string;
  source: string;
}

/** 题目指定的回绕检查用例（保持五行原样，测试直接引用）。 */
export const WRAP_CHECK_SOURCE = [
  'MOV R0, 65535',
  'MOV R1, 1',
  'ADD R0, R1',
  'STORE 7, R0',
  'HALT',
  '',
].join('\n');

export const WRAP_PRESET: Preset = {
  id: 'wrap-check',
  name: '回绕检查（65535+1）',
  tag: '题目用例',
  description: 'MOV R0,65535 / MOV R1,1 / ADD R0,R1 / STORE 7,R0 / HALT：验证 ADD 模 65536 回绕后 R0=0、内存地址 7=0，HALT 时 PC 停在第 5 条。',
  source: [
    '; 题目指定用例：验证 16 位加法回绕',
    '; 65535 + 1 在模 65536 下等于 0',
    'MOV R0, 65535',
    'MOV R1, 1',
    'ADD R0, R1',
    'STORE 7, R0',
    'HALT',
    '',
  ].join('\n'),
};

export const HOT_LOOP_PRESET: Preset = {
  id: 'hot-loop',
  name: '热循环基准（计数+累加+写内存）',
  tag: '性能对比',
  description:
    'R0 作为递减计数器（用 R3=65535 充当 -1），循环体内累加 R1、写内存 16、回减并 JNZ。默认 3000 轮、动态执行约 12005 条指令，用于比较逐条解码与基本块编译；在循环指令上设断点可观察每轮再次命中。',
  source: [
    '; 热循环：3000 轮计数循环',
    '; R0=计数器  R1=累加和  R2=常数1  R3=65535(即 -1 的 16 位表示)',
    'MOV R0, 3000',
    'MOV R1, 0',
    'MOV R2, 1',
    'MOV R3, 65535',
    'loop:',
    'ADD R1, R2',
    'STORE 16, R1',
    'ADD R0, R3',
    'JNZ R0, loop',
    'HALT',
    '',
  ].join('\n'),
};

export const SUM_LOAD_PRESET: Preset = {
  id: 'sum-load',
  name: '求和循环 + LOAD 读回',
  tag: '全指令覆盖',
  description:
    '把递减中的计数器 R0（10,9,…,1）直接累加进 R1，得到 55，并逐轮写入地址 32；循环结束后用 LOAD 从地址 32 读回（55）覆盖 R3，再 STORE 到地址 33，演示 LOAD/STORE 与全部六条指令。',
  source: [
    '; 计算 10+9+...+1 = 55：把递减计数器本身累加',
    '; R0=计数器兼加数  R1=累加和  R3=65535(即 -1 的 16 位表示)',
    'MOV R0, 10',
    'MOV R1, 0',
    'MOV R3, 65535',
    'loop:',
    'ADD R1, R0',
    'STORE 32, R1',
    'ADD R0, R3',
    'JNZ R0, loop',
    'LOAD R3, 32',
    'STORE 33, R3',
    'HALT',
    '',
  ].join('\n'),
};

export const FALL_OFF_PRESET: Preset = {
  id: 'fall-off',
  name: '缺少 HALT（取指越界演示）',
  tag: '错误暂停',
  description: '程序没有 HALT：三条指令顺序执行完后 PC=3 越出长度为 3 的指令数组，下一次取指进入“取指错误”暂停，且不改变机器态。',
  source: [
    '; 故意不写 HALT：观察取指越界暂停',
    'MOV R0, 1',
    'MOV R1, 2',
    'ADD R0, R1',
    '',
  ].join('\n'),
};

export const ERROR_DEMO_PRESET: Preset = {
  id: 'error-demo',
  name: '错误示例（装载前拒绝）',
  tag: '语法校验',
  description: '集中展示立即数越界、非法寄存器、非法地址、未定义标签、重复标签等问题；点击“装载”后会在对应源码行给出错误，且不会影响当前已装载程序。',
  source: [
    '; 错误示例：装载时会被逐行定位并拒绝',
    'MOV R0, 70000',
    'MOV R9, 1',
    'STORE 256, R0',
    'JNZ R0, nowhere',
    'loop:',
    'MOV R0, 1',
    'JNZ R0, loop',
    'loop:',
    'HALT',
    '',
  ].join('\n'),
};

/**
 * 有界输入测试台题目指定场景 A：分支回绕。
 * 严格按题目序列：MOV R1,1 → ADD R0,R1 → JNZ R0, NONZERO。
 * R0 初值域 {0, 65535} 时：
 *   R0=0     → ADD 后 R0=1（非零）→ JNZ 走真边到 NONZERO（非零路，mem[7]=1）；
 *   R0=65535 → ADD 模 65536 回绕为 0 → JNZ 走假边顺序进入零路（mem[7]=0）。
 * 两条边都必须在声明域 + N 内被覆盖，并各有具体输入见证。
 */
export const BRANCH_WRAP_SOURCE = [
  '; 测试台场景 A：ADD 回绕改变 JNZ 走边（题目指定序列）',
  '; 输入 R0 由测试台初态域给定，例如 {0, 65535}；R1 被 MOV 覆盖为 1',
  'MOV R1, 1',
  'ADD R0, R1',
  'JNZ R0, NONZERO',
  '; 假边（零路）：ADD 结果为 0 —— 仅 R0 初值 65535 回绕时发生',
  'MOV R2, 0',
  'STORE 7, R2',
  'HALT',
  'NONZERO:',
  '; 真边（非零路）：ADD 结果非 0（R0 初值 0 时结果为 1）',
  'MOV R2, 1',
  'STORE 7, R2',
  'HALT',
  '',
].join('\n');

export const BRANCH_WRAP_PRESET: Preset = {
  id: 'branch-wrap',
  name: '分支回绕测试台用例（R0 域 {0,65535}）',
  tag: '测试台·题目',
  description:
    'MOV R1,1 / ADD R0,R1 / JNZ R0,NONZERO：R0 初值 0 走非零真边（mem[7]=1），R0 初值 65535 经模 65536 回绕为 0 走零假边（mem[7]=0）。供“有界输入测试台”验证回绕对分支的影响。',
  source: BRANCH_WRAP_SOURCE,
};

/**
 * 生成长共同前缀对比程序（场景 B）。
 * 前 prefixPairs*3 条指令是与 R0/R1 输入无关的公共初始化（累加常数并写内存），
 * 之后用 R3=65533（即 -3 的 16 位表示）与两个小域输入 R0∈{0,1,2}、R1∈{0,1}
 * 组合出可回绕的分支值：仅 (R0=2,R1=1) 使 (R0+65533+R1) mod 65536 = 0 走假边，
 * 其余 5 组走真边。枚举引擎对每组输入重复整条长前缀；符号引擎只符号执行一次前缀。
 */
export function buildPrefixCompareSource(prefixPairs = 16): string {
  const lines: string[] = [
    '; 测试台场景 B：两个输入寄存器小域 + 长共同前缀（引擎工作量对比）',
    '; R0 域 {0,1,2}，R1 域 {0,1}；前缀与输入无关，枚举重复执行、符号法复用',
    'MOV R2, 0',
  ];
  for (let i = 1; i <= prefixPairs; i += 1) {
    lines.push(`MOV R2, ${i}`);
    lines.push('ADD R3, R2');
    lines.push(`STORE ${100 + (i % 16)}, R3`);
  }
  lines.push('MOV R3, 65533'); // -3 的 16 位表示，使输入组合可回绕到 0
  lines.push('ADD R0, R3'); // R0 = (R0 - 3) mod 65536
  lines.push('ADD R1, R0'); // R1 = (R1 + R0) mod 65536
  lines.push('JNZ R1, DONE');
  lines.push('; 假边（零路）：仅 R0=2, R1=1 时总和回绕为 0');
  lines.push('MOV R2, 0');
  lines.push('STORE 7, R2');
  lines.push('HALT');
  lines.push('DONE:');
  lines.push('; 真边（非零路）：其余 5 组输入');
  lines.push('MOV R2, 1');
  lines.push('STORE 7, R2');
  lines.push('HALT');
  lines.push('');
  return lines.join('\n');
}

export const PREFIX_COMPARE_SOURCE = buildPrefixCompareSource(16);

export const PREFIX_COMPARE_PRESET: Preset = {
  id: 'prefix-compare',
  name: '长前缀双输入对比（R0{0,1,2} R1{0,1}）',
  tag: '测试台·对比',
  description:
    '约 50 条与输入无关的长共同前缀后，用 16 位回绕组合 R0/R1 小域（共 6 组）触发 JNZ：1 组走零假边、5 组走非零真边。用于比较枚举逐条执行与符号前缀分裂两种引擎的工作量与覆盖一致性。',
  source: PREFIX_COMPARE_SOURCE,
};

export const PRESETS: Preset[] = [
  WRAP_PRESET,
  HOT_LOOP_PRESET,
  SUM_LOAD_PRESET,
  FALL_OFF_PRESET,
  ERROR_DEMO_PRESET,
  BRANCH_WRAP_PRESET,
  PREFIX_COMPARE_PRESET,
];

/** 应用启动时默认装载的程序（用户打开即可单步）。 */
export const DEFAULT_PRESET = WRAP_PRESET;
