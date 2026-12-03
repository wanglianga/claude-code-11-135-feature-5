/**
 * 有界输入测试台面板（教师视角）。
 *
 * 配置（域 / N / 等值断言 / 目标 JNZ 边）→ Studio 在独立机器实例上运行
 * testbench.runTestBench（枚举 + 符号双路并交叉校验）→ 展示：
 *  - 双路等价徽标与工作量对比（枚举重复长前缀 vs 符号复用前缀）；
 *  - 每条目标 JNZ 真/假边覆盖、精确 16 位条件、代表输入与逐步见证；
 *  - HALT 等值断言通过/失败统计与全部失败输入；
 *  - N 内未 HALT 的超界输入（单列，不算失败）与取指越界；
 *  - 每个见证可展开逐步快照/参考机核对结果，并可“重新装载为新调试初态”。
 *
 * 面板只持有表单草稿；结果保存在 Studio 快照中，键（程序身份+配置指纹）
 * 与当前表单不一致时显示“旧覆盖已失效”。
 */
import { useEffect, useRef, useState } from 'react';
import type { Studio } from '../vm/studio';
import { assemble } from '../vm/assembler';
import { hex4, newId } from '../vm/util';
import {
  BENCH_SCENARIOS,
  createWitness,
  DEFAULT_BENCH_N,
  normalizeConfig,
  parseValueSetText,
  testBenchKey,
} from '../vm/testbench';
import type {
  EdgeCoverage,
  TestBenchConfig,
  TestBenchRun,
  TestWitness,
} from '../vm/testbench';
import type { LoadedProgram } from '../vm/types';

// ---- 表单草稿（全部是文本，便于教师编辑；运行时再解析/校验） ----

interface MemRowDraft {
  id: string;
  addr: string;
  values: string;
}
interface AssertRowDraft {
  id: string;
  kind: 'reg' | 'mem';
  index: string;
  expected: string;
}
interface FormDraft {
  n: string;
  regTexts: string[];
  memRows: MemRowDraft[];
  asserts: AssertRowDraft[];
  jnzPcs: number[];
}

function formFromConfig(c: TestBenchConfig): FormDraft {
  return {
    n: String(c.maxSteps),
    regTexts: c.domain.regs.map((set) => set.join(', ')),
    memRows: c.domain.mem.map((d) => ({ id: newId('mem'), addr: String(d.addr), values: d.values.join(', ') })),
    asserts: c.assertions.map((a) => ({ id: a.id, kind: a.kind, index: String(a.index), expected: String(a.expected) })),
    jnzPcs: [...c.jnzPcs],
  };
}

function initialForm(program: LoadedProgram | null): FormDraft {
  return {
    n: String(DEFAULT_BENCH_N),
    regTexts: ['0', '0', '0', '0'],
    memRows: [],
    asserts: [],
    jnzPcs: program ? program.instructions.filter((i) => i.op === 'JNZ').map((i) => i.index) : [],
  };
}

interface ParsedForm {
  config: TestBenchConfig | null;
  errors: string[];
  key: string | null;
}

/**
 * 面板在页签切换时会被 App 卸载；表单草稿在页面会话内缓存，
 * 重新挂载时优先恢复最近一次结果对应的配置（避免“结果还在、表单被重置”的假失效）。
 */
let cachedForm: FormDraft | null = null;

function parseForm(form: FormDraft, program: LoadedProgram): ParsedForm {
  const errors: string[] = [];
  const regs = form.regTexts.map((text, r) => {
    const parsed = parseValueSetText(text, `R${r}`);
    errors.push(...parsed.errors);
    return parsed.values;
  });

  const memRows: TestBenchConfig['domain']['mem'] = [];
  for (const row of form.memRows) {
    const addr = Number(row.addr);
    if (!Number.isInteger(addr) || addr < 0 || addr > 255) {
      errors.push(`初始内存单元地址 “${row.addr}” 非法：必须是 0–255 的整数。`);
      continue;
    }
    const parsed = parseValueSetText(row.values, `内存[${addr}]`);
    errors.push(...parsed.errors);
    if (parsed.values.length > 0) memRows.push({ addr, values: parsed.values });
  }

  const assertions = form.asserts.map((a, i) => ({
    id: a.id || `assert-${i + 1}`,
    kind: a.kind,
    index: Number(a.index),
    expected: Number(a.expected),
  }));

  const raw: TestBenchConfig = {
    maxSteps: Number(form.n),
    domain: { regs, mem: memRows },
    assertions,
    jnzPcs: form.jnzPcs,
  };
  const norm = normalizeConfig(raw, program);
  errors.push(...norm.errors);
  return {
    config: norm.config,
    errors: [...new Set(errors)],
    key: norm.config ? testBenchKey(program, norm.config) : null,
  };
}

function insnText(program: LoadedProgram | null, run: TestBenchRun, pc: number): string {
  if (program && program.id === run.programId && pc >= 0 && pc < program.instructions.length) {
    return program.instructions[pc].text;
  }
  const source = run.witnesses.find((w) => w.programSource)?.programSource;
  if (source) {
    const a = assemble(source, run.programName);
    if (a.ok && pc < a.program.instructions.length) return a.program.instructions[pc].text;
  }
  return `PC ${pc}`;
}

export function TestBenchPanel({ studio, onLoadPreset }: { studio: Studio; onLoadPreset: (presetId: string) => void }) {
  const s = studio.snap;
  const program = s.program;
  const run = s.tbRun;
  const [form, setForm] = useState<FormDraft>(() => {
    if (cachedForm) return cachedForm;
    if (s.tbRun) return formFromConfig(s.tbRun.config);
    return initialForm(studio.snap.program);
  });
  const [localErrors, setLocalErrors] = useState<string[]>([]);
  const [activeWitness, setActiveWitness] = useState<TestWitness | null>(null);
  const runProgramRef = useRef<LoadedProgram | null>(null);

  useEffect(() => {
    cachedForm = form;
  }, [form]);

  const parsed = program ? parseForm(form, program) : null;
  const stale = !!run && !!parsed?.key && run.key !== parsed.key;

  // 主编辑器切换/装载程序后，裁剪已不存在的 JNZ 勾选
  const programId = program?.id ?? null;
  useEffect(() => {
    if (!program) return;
    const jnz = new Set(program.instructions.filter((i) => i.op === 'JNZ').map((i) => i.index));
    setForm((f) => {
      const kept = f.jnzPcs.filter((p) => jnz.has(p));
      return kept.length === f.jnzPcs.length ? f : { ...f, jnzPcs: kept };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [programId]);

  // 新一轮结果到达时收起旧见证
  const runKey = run?.key ?? null;
  useEffect(() => {
    setActiveWitness(null);
  }, [runKey]);

  const patch = (p: Partial<FormDraft>): void => setForm((f) => ({ ...f, ...p }));

  const applyScenario = (scenarioId: string): void => {
    const sc = BENCH_SCENARIOS.find((x) => x.id === scenarioId);
    if (!sc) return;
    onLoadPreset(sc.id); // 经 App 同步编辑器草稿 / 预设下拉 / Studio 装载
    const assembled = assemble(sc.source, sc.title);
    if (assembled.ok) setForm(formFromConfig(sc.buildConfig(assembled.program)));
    setLocalErrors([]);
    setActiveWitness(null);
  };

  const handleRun = (): void => {
    if (!program || s.tbRunning) return;
    const parsedNow = parseForm(form, program);
    setLocalErrors(parsedNow.errors);
    if (!parsedNow.config || parsedNow.errors.length > 0) return;
    runProgramRef.current = program;
    setActiveWitness(null);
    void studio.runTestBench(parsedNow.config);
  };

  const toggleJnz = (pc: number): void => {
    setForm((f) => ({
      ...f,
      jnzPcs: f.jnzPcs.includes(pc) ? f.jnzPcs.filter((p) => p !== pc) : [...f.jnzPcs, pc].sort((a, b) => a - b),
    }));
  };

  const resolveRunProgram = (r: TestBenchRun): LoadedProgram | null => {
    const current = studio.snap.program;
    if (current && current.id === r.programId) return current;
    const ref = runProgramRef.current;
    if (ref && ref.id === r.programId) return ref;
    const source = r.witnesses.find((w) => w.programSource)?.programSource;
    if (source) {
      const a = assemble(source, r.programName);
      if (a.ok) return a.program;
    }
    return current;
  };

  const openEdgeWitness = (cov: EdgeCoverage): void => {
    if (!run) return;
    const collected = run.witnesses.find(
      (w) => w.kind === 'jnz-edge' && w.jnzPc === cov.jnzPc && w.edge === cov.edge,
    );
    if (collected) {
      setActiveWitness(collected);
      return;
    }
    const prog = resolveRunProgram(run);
    const idx = cov.representativeIndex ?? 0;
    const assignment = run.enumeration.cases[idx].assignment;
    if (!prog) return;
    setActiveWitness(
      createWitness(prog, assignment, run.config.maxSteps, {
        id: `lazy-edge-${cov.jnzPc}-${cov.edge}`,
        kind: 'jnz-edge',
        title: `JNZ @PC${cov.jnzPc} ${cov.edge === 'true' ? '真边' : '假边'}见证`,
        detail: `代表输入 ${assignment.label}。`,
        jnzPc: cov.jnzPc,
        edge: cov.edge,
      }),
    );
  };

  const openCaseWitness = (index: number, kind: 'assertion-failure' | 'budget' | 'fetch'): void => {
    if (!run) return;
    const collected = run.witnesses.find((w) => w.assignmentIndex === index && w.kind === kind);
    if (collected) {
      setActiveWitness(collected);
      return;
    }
    const prog = resolveRunProgram(run);
    const c = run.enumeration.cases[index];
    if (!prog) return;
    setActiveWitness(
      createWitness(prog, c.assignment, run.config.maxSteps, {
        id: `lazy-${kind}-${index}`,
        kind,
        title: `输入组 #${index} · ${kind === 'assertion-failure' ? '断言失败' : kind === 'budget' ? '超界' : '取指越界'}见证`,
        detail: `输入 ${c.assignment.label}；停止原因 ${c.stopReason}，已执行 ${c.executed} 条。`,
      }),
    );
  };

  const errors = [...localErrors, ...(s.tbError ?? [])];
  const currentJnz = program ? program.instructions.map((ins, pc) => ({ ins, pc })).filter((x) => x.ins.op === 'JNZ') : [];

  return (
    <div className="tb-panel">
      <div className="tb-intro">
        <p>
          为当前已装载程序建立<b>有界输入测试台</b>：教师声明 R0–R3 与有限内存单元的取值集合（其余内存为 0）、
          每例最多 <b>N</b> 条提交指令、HALT 时的等值断言与目标 JNZ 的真/假边。测试台在
          <b>独立机器实例</b>上运行，不影响当前手工调试局；内部同时跑<b>全量枚举</b>与
          <b>符号前缀分裂</b>两路并交叉校验——16 位 ADD 严格模 65536、JNZ 按精确零判断在有限域上过滤，
          不用外部求解器，也不把回绕算术当无界整数。
        </p>
        <div className="tb-scenario-row">
          {BENCH_SCENARIOS.map((sc) => (
            <button key={sc.id} type="button" className="btn btn-accent btn-sm" onClick={() => applyScenario(sc.id)} title={sc.description}>
              载入场景：{sc.title}
            </button>
          ))}
        </div>
      </div>

      {/* ---------------- 配置表单 ---------------- */}
      <div className="tb-form card-inner">
        <div className="tb-form-title">
          <h3>本轮声明（改程序 / 域 / N / 断言后旧覆盖立即失效）</h3>
          <span className="tb-target-program" title="测试台针对当前已装载程序运行">
            目标程序：{program ? `${program.name}（${program.instructions.length} 条指令 · ${program.id}）` : '无'}
          </span>
        </div>

        <div className="tb-form-grid">
          <label className="tb-field tb-n-field">
            <span>每例指令上限 N</span>
            <input
              type="number"
              className="num-input"
              min={1}
              max={100000}
              value={form.n}
              onChange={(e) => patch({ n: e.target.value })}
              aria-label="每例最多执行的提交指令数 N"
            />
          </label>
          <div className="tb-reg-domains">
            {form.regTexts.map((text, r) => (
              <label key={r} className="tb-field tb-reg-field">
                <span className="tb-reg-label">R{r} 输入域</span>
                <input
                  className="text-input tb-value-input"
                  value={text}
                  placeholder="如 0, 65535（留空=0）"
                  onChange={(e) => {
                    const regTexts = form.regTexts.slice();
                    regTexts[r] = e.target.value;
                    patch({ regTexts });
                  }}
                  aria-label={`R${r} 有限初值集合`}
                />
              </label>
            ))}
          </div>
        </div>

        <div className="tb-subblock">
          <div className="tb-subhead">
            <b>初始内存单元取值集合</b>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => patch({ memRows: [...form.memRows, { id: newId('mem'), addr: '7', values: '' }] })}
            >
              + 添加内存单元域
            </button>
          </div>
          {form.memRows.length === 0 ? (
            <div className="tb-hint">未声明内存域：所有 256 个内存单元初值均为 0（可添加如 地址 10、值集合 0, 5）。</div>
          ) : (
            <div className="tb-row-list">
              {form.memRows.map((row) => (
                <div key={row.id} className="tb-edit-row">
                  <label className="tb-field tb-addr-field">
                    <span>地址</span>
                    <input
                      type="number"
                      className="num-input"
                      min={0}
                      max={255}
                      value={row.addr}
                      onChange={(e) => patch({ memRows: form.memRows.map((m) => (m.id === row.id ? { ...m, addr: e.target.value } : m)) })}
                      aria-label="初始内存单元地址"
                    />
                  </label>
                  <input
                    className="text-input tb-value-input"
                    value={row.values}
                    placeholder="该单元的有限取值集合，如 0, 255（0–65535）"
                    onChange={(e) => patch({ memRows: form.memRows.map((m) => (m.id === row.id ? { ...m, values: e.target.value } : m)) })}
                    aria-label={`内存地址 ${row.addr} 的取值集合`}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm tb-row-del"
                    onClick={() => patch({ memRows: form.memRows.filter((m) => m.id !== row.id) })}
                    aria-label="删除该内存域"
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="tb-subblock">
          <div className="tb-subhead">
            <b>HALT 等值断言（仅在 HALT 时检查；超界不评估）</b>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                patch({
                  asserts: [...form.asserts, { id: newId('assert'), kind: 'reg', index: '0', expected: '0' }],
                })
              }
            >
              + 添加断言
            </button>
          </div>
          {form.asserts.length === 0 ? (
            <div className="tb-hint">暂无断言：测试台仍会检查 JNZ 边覆盖与超界分类。</div>
          ) : (
            <div className="tb-row-list">
              {form.asserts.map((a, i) => (
                <div key={a.id} className="tb-edit-row">
                  <select
                    className="select tb-kind-select"
                    value={a.kind}
                    onChange={(e) => patch({ asserts: form.asserts.map((x) => (x.id === a.id ? { ...x, kind: e.target.value as 'reg' | 'mem' } : x)) })}
                    aria-label="断言目标类型"
                  >
                    <option value="reg">寄存器</option>
                    <option value="mem">内存地址</option>
                  </select>
                  {a.kind === 'reg' ? (
                    <select
                      className="select tb-index-select"
                      value={a.index}
                      onChange={(e) => patch({ asserts: form.asserts.map((x) => (x.id === a.id ? { ...x, index: e.target.value } : x)) })}
                      aria-label="断言寄存器号"
                    >
                      {[0, 1, 2, 3].map((r) => (
                        <option key={r} value={r}>
                          R{r}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="number"
                      className="num-input tb-index-input"
                      min={0}
                      max={255}
                      value={a.index}
                      onChange={(e) => patch({ asserts: form.asserts.map((x) => (x.id === a.id ? { ...x, index: e.target.value } : x)) })}
                      aria-label="断言内存地址"
                    />
                  )}
                  <span className="tb-eq">=</span>
                  <input
                    className="text-input tb-expected-input"
                    value={a.expected}
                    placeholder="期望值 0–65535（支持 0x）"
                    onChange={(e) => patch({ asserts: form.asserts.map((x) => (x.id === a.id ? { ...x, expected: e.target.value } : x)) })}
                    aria-label={`第 ${i + 1} 条断言期望值`}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm tb-row-del"
                    onClick={() => patch({ asserts: form.asserts.filter((x) => x.id !== a.id) })}
                    aria-label="删除该断言"
                  >
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="tb-subblock">
          <div className="tb-subhead">
            <b>检查 JNZ 真 / 假边可达性</b>
            <div className="tb-jnz-tools">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => patch({ jnzPcs: currentJnz.map((x) => x.pc) })}>
                全选
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => patch({ jnzPcs: [] })}>
                清空
              </button>
            </div>
          </div>
          {currentJnz.length === 0 ? (
            <div className="tb-hint">当前已装载程序中没有 JNZ 指令。</div>
          ) : (
            <div className="tb-jnz-list">
              {currentJnz.map(({ ins, pc }) => (
                <label key={pc} className={`tb-jnz-check ${form.jnzPcs.includes(pc) ? 'is-on' : ''}`}>
                  <input type="checkbox" checked={form.jnzPcs.includes(pc)} onChange={() => toggleJnz(pc)} />
                  <code>PC {pc}</code>
                  <span className="tb-jnz-text">
                    第 {ins.line} 行 · {ins.text}
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>

        {errors.length > 0 ? (
          <ul className="tb-errors" role="alert">
            {errors.slice(0, 10).map((e, i) => (
              <li key={`${i}-${e}`}>{e}</li>
            ))}
            {errors.length > 10 ? <li>…共 {errors.length} 个问题</li> : null}
          </ul>
        ) : null}

        <div className="tb-run-row">
          <button type="button" className="btn btn-primary" disabled={!program || s.tbRunning} onClick={handleRun}>
            {s.tbRunning ? '测试台运行中（枚举 + 符号双路）…' : '运行有界测试台（双引擎交叉校验）'}
          </button>
          <span className="tb-run-hint">
            域组合上限 {parsed?.config ? parsed.config.domain.regs.reduce((k, x) => k * x.length, 1) * parsed.config.domain.mem.reduce((k, d) => k * d.values.length, 1) : '—'} 组 ·
            结果键 {run ? run.key.slice(0, 26) + '…' : '未运行'}
          </span>
        </div>
      </div>

      {s.tbRunning ? <div className="tb-running">正在独立机器实例上枚举全部输入并进行符号分裂探索…</div> : null}

      {run ? (
        <div className="tb-result">
          {stale ? (
            <div className="tb-stale" role="status">
              ⚠ 当前表单（程序 / 域 / N / 断言 / JNZ 选择）与本次结果的配置指纹不一致——<b>旧覆盖已失效</b>，请重新运行测试台。
            </div>
          ) : null}

          <div className={`tb-equivalence ${run.equivalence.equivalent ? 'is-ok' : 'is-bad'}`}>
            {run.equivalence.equivalent ? (
              <>
                ✓ 枚举与符号两路在声明域（{run.domainInfo.assignments} 组输入）与 N={run.config.maxSteps} 内
                <b>覆盖与断言结果完全一致</b>：停止原因、执行步数、断言实际值、目标边下标集合全部相同。
              </>
            ) : (
              <>
                ✗ 双引擎结果不一致（{run.equivalence.mismatches.length} 处）：
                {run.equivalence.mismatches.slice(0, 4).map((m) => (
                  <div key={m}>· {m}</div>
                ))}
              </>
            )}
          </div>

          <div className="tb-stat-grid">
            <StatTile label="输入组合" value={String(run.domainInfo.assignments)} sub={`R 域 ${run.domainInfo.regCounts.join('/')} · 内存域 ${run.domainInfo.memCells} 单元`} />
            <StatTile label="HALT 用例" value={String(run.enumeration.counts.halt)} tone="ok" sub={`断言通过 ${run.enumeration.counts.assertionPass} 项次`} />
            <StatTile label="断言失败用例" value={String(run.enumeration.failureIndexes.length)} tone={run.enumeration.failureIndexes.length ? 'bad' : 'ok'} sub={`${run.enumeration.failureIndexes.length} 组输入在 HALT 后等值不成立（断言项次失败 ${run.enumeration.counts.assertionFail}）`} />
            <StatTile label="超界（N 内未 HALT）" value={String(run.enumeration.counts.budget)} tone={run.enumeration.counts.budget ? 'warn' : 'ok'} sub="单列；不是断言失败，也不能证明无限循环" />
            <StatTile label="取指越界" value={String(run.enumeration.counts.fetch)} tone={run.enumeration.counts.fetch ? 'warn' : 'ok'} sub="PC 越出指令数组，机器态未被取指改变" />
            <StatTile label="符号叶节点 / 分裂" value={`${run.symbolic.leaves} / ${run.symbolic.work.branchSplits}`} sub={`候选求值 ${run.symbolic.work.candidateEvals} 次（无外部求解器）`} />
          </div>

          {/* 分支边覆盖 */}
          <section className="tb-section">
            <h4>目标 JNZ 真 / 假边覆盖</h4>
            {run.coverage.length === 0 ? <div className="tb-hint">本轮没有声明 JNZ 检查目标。</div> : (
              <div className="tb-cov-list">
                {run.coverage.map((cov) => {
                  const witness = run.witnesses.find((w) => w.kind === 'jnz-edge' && w.jnzPc === cov.jnzPc && w.edge === cov.edge);
                  return (
                    <div key={`${cov.jnzPc}-${cov.edge}`} className={`tb-cov-row ${cov.reachable ? 'is-reach' : 'is-dead'}`}>
                      <div className="tb-cov-main">
                        <span className={`tb-edge-badge ${cov.edge === 'true' ? 'edge-true' : 'edge-false'}`}>
                          {cov.edge === 'true' ? '真边 · 非零跳转' : '假边 · 为零顺序'}
                        </span>
                        <code className="tb-cov-pc">PC {cov.jnzPc}</code>
                        <span className="tb-cov-insn">{insnText(program, run, cov.jnzPc)}</span>
                        {cov.reachable ? (
                          <span className="tb-cov-reach">
                            可达 · {cov.assignmentIndexes.length} 组输入
                            {cov.representativeLabel ? `；代表 ${cov.representativeLabel}` : ''}
                          </span>
                        ) : (
                          <span className="tb-cov-dead">
                            声明域 + N 内不可达：{run.domainInfo.assignments} 组有限输入已全部过滤，无一走该边（双引擎一致）
                          </span>
                        )}
                        {cov.symbolicCondition ? <span className="tb-cond">符号条件：{cov.symbolicCondition}</span> : null}
                      </div>
                      <div className="tb-cov-actions">
                        {cov.reachable ? (
                          <>
                            <button type="button" className="btn btn-sm" onClick={() => openEdgeWitness(cov)}>
                              {witness ? '查看逐步见证' : '生成见证'}
                            </button>
                            {witness ? (
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => studio.loadWitnessIntoDebug(witness)}>
                                载入为调试初态
                              </button>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 断言结果 */}
          <section className="tb-section">
            <h4>HALT 等值断言结果</h4>
            {run.assertionSummary.length === 0 ? <div className="tb-hint">本轮没有声明等值断言。</div> : (
              <div className="tb-assert-list">
                {run.assertionSummary.map((a) => (
                  <div key={a.id} className="tb-assert-row">
                    <div className="tb-assert-head">
                      <code>
                        {a.kind === 'reg' ? `R${a.index}` : `M[${a.index}]`} = {a.expected}
                      </code>
                      <span className={`tb-assert-count ${a.failCount > 0 ? 'is-bad' : 'is-ok'}`}>
                        评估 {a.evaluatedCases} · 通过 {a.passCount} · 失败 {a.failCount}
                      </span>
                    </div>
                    {a.failingIndexes.length > 0 ? (
                      <div className="tb-fail-inputs">
                        {a.failingIndexes.slice(0, 200).map((idx) => {
                          const c = run.enumeration.cases[idx];
                          const bad = c.assertionResults.find((o) => o.id === a.id);
                          return (
                            <button key={idx} type="button" className="tb-input-chip is-fail" onClick={() => openCaseWitness(idx, 'assertion-failure')} title="点击查看该输入的逐步见证">
                              #${idx} {c.assignment.label}
                              {bad && bad.actual !== null ? <span className="tb-chip-actual">实际 {bad.actual}</span> : null}
                            </button>
                          );
                        })}
                        {a.failingIndexes.length > 200 ? <span className="tb-hint">…另有 {a.failingIndexes.length - 200} 组（可缩小域后重跑，或用核心 API 按序号 createWitness）</span> : null}
                      </div>
                    ) : (
                      <div className="tb-hint">所有到达 HALT 的用例均满足该断言（超界用例不参与评估）。</div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 超界与取指清单 */}
          {(run.enumeration.budgetIndexes.length > 0 || run.enumeration.fetchIndexes.length > 0) ? (
            <section className="tb-section">
              <h4>超界 / 取指越界输入（单列）</h4>
              {run.enumeration.budgetIndexes.length > 0 ? (
                <div className="tb-budget-block">
                  <div className="tb-subhead"><b className="tone-warn">预算 N={run.config.maxSteps} 耗尽仍未 HALT：{run.enumeration.budgetIndexes.length} 组</b>
                    <button type="button" className="btn btn-sm" onClick={() => openCaseWitness(run.enumeration.budgetIndexes[0], 'budget')}>查看代表见证</button>
                  </div>
                  <div className="tb-fail-inputs">
                    {run.enumeration.budgetIndexes.slice(0, 200).map((idx) => (
                      <button key={idx} type="button" className="tb-input-chip is-warn" onClick={() => openCaseWitness(idx, 'budget')}>
                        #${idx} {run.enumeration.cases[idx].assignment.label}（{run.enumeration.cases[idx].executed} 步, PC={run.enumeration.cases[idx].finalPc}）
                      </button>
                    ))}
                    {run.enumeration.budgetIndexes.length > 200 ? <span className="tb-hint">…共 {run.enumeration.budgetIndexes.length} 组，仅展示前 200</span> : null}
                  </div>
                </div>
              ) : null}
              {run.enumeration.fetchIndexes.length > 0 ? (
                <div className="tb-budget-block">
                  <div className="tb-subhead"><b className="tone-bad">取指越界：{run.enumeration.fetchIndexes.length} 组</b>
                    <button type="button" className="btn btn-sm" onClick={() => openCaseWitness(run.enumeration.fetchIndexes[0], 'fetch')}>查看代表见证</button>
                  </div>
                  <div className="tb-fail-inputs">
                    {run.enumeration.fetchIndexes.map((idx) => (
                      <button key={idx} type="button" className="tb-input-chip is-bad" onClick={() => openCaseWitness(idx, 'fetch')}>
                        #${idx} {run.enumeration.cases[idx].assignment.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>
          ) : null}

          {/* 引擎工作量对比 */}
          <section className="tb-section">
            <h4>所选两路引擎工作量对比</h4>
            <EngineCompare run={run} />
          </section>

          {/* 见证查看器 */}
          {activeWitness ? <WitnessCard witness={activeWitness} onLoadDebug={() => studio.loadWitnessIntoDebug(activeWitness)} onClose={() => setActiveWitness(null)} /> : null}

          <p className="tb-footnote">
            所有见证均已由父任务参考机（<code>stepDecode</code> 权威参考路径）在<b>全新机器实例</b>上按相同输入重跑并逐拍比对快照；
            测试台运行不改变当前手工调试局。点击“载入为调试初态”会<b>重新装载</b>见证所属程序并应用该组初态（PC=0），
            而不是把输入硬写进当前暂停的机器。
          </p>
        </div>
      ) : !s.tbRunning && errors.length === 0 ? (
        <div className="tab-empty">
          配置好上方域 / N / 断言 / JNZ 目标后点击「运行有界测试台」；或直接点击顶部两个
          <b> 题目场景 </b>按钮一键载入「回绕分支 R0{'{'}0,65535{'}'}」与「双寄存器长前缀」对比程序。
        </div>
      ) : null}
    </div>
  );
}

function StatTile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'ok' | 'bad' | 'warn' }) {
  return (
    <div className={`tb-stat ${tone ? `tone-${tone}` : ''}`}>
      <span className="tb-stat-label">{label}</span>
      <b className="tb-stat-value">{value}</b>
      {sub ? <span className="tb-stat-sub">{sub}</span> : null}
    </div>
  );
}

function EngineCompare({ run }: { run: TestBenchRun }) {
  const e = run.enumeration.work;
  const y = run.symbolic.work;
  const maxWork = Math.max(e.concreteSteps, y.symbolicTransfers, 1);
  const rows = [
    { name: '全量枚举（每组输入逐条执行）', work: e.concreteSteps, unit: '条动态指令', ms: e.durationMs, color: '#f0883e', detail: `${run.enumeration.cases.length} 组 × 至多 ${run.config.maxSteps} 步；每条都走解码+原子转移` },
    { name: '符号前缀分裂（复用公共前缀）', work: y.symbolicTransfers, unit: '次符号转移', ms: y.durationMs, color: '#46e0c8', detail: `${run.symbolic.leaves} 个叶路径 · ${y.branchSplits} 次分支分裂 · ${y.candidateEvals} 次有限域条件求值` },
  ];
  return (
    <div className="tb-engine">
      {rows.map((r) => (
        <div key={r.name} className="tb-engine-row">
          <div className="tb-engine-head">
            <b>{r.name}</b>
            <span className="tb-engine-num">
              {r.work.toLocaleString()} {r.unit} · {r.ms.toFixed(2)} ms
            </span>
          </div>
          <div className="tb-bar-track">
            <div className="tb-bar-fill" style={{ width: `${Math.max(2, (r.work / maxWork) * 100)}%`, background: r.color }} />
          </div>
          <div className="tb-engine-detail">{r.detail}</div>
        </div>
      ))}
      <div className="tb-engine-conclusion">
        {y.symbolicTransfers < e.concreteSteps ? (
          <>长共同前缀被符号路只执行一次并在分支处分裂复用：符号转移量约为枚举动态指令的 <b>{(y.symbolicTransfers / Math.max(1, e.concreteSteps) * 100).toFixed(1)}%</b>；两路覆盖与断言结果仍逐用例一致（见顶部徽标）。</>
        ) : (
          <>本轮程序前缀很短或分支很多，两路工作量接近；等价性交叉校验仍然成立。</>
        )}
      </div>
    </div>
  );
}

function WitnessCard({ witness: w, onLoadDebug, onClose }: { witness: TestWitness; onLoadDebug: () => void; onClose: () => void }) {
  const ref = w.reference;
  const nonzeroMem = w.finalState.mem.map((v, addr) => ({ v, addr })).filter((x) => x.v !== 0);
  return (
    <div className={`tb-witness ${ref.matched ? 'is-verified' : 'is-unverified'}`}>
      <div className="tb-witness-head">
        <div>
          <h4>{w.title}</h4>
          <p className="tb-witness-detail">{w.detail}</p>
          <p className="tb-witness-input">
            具体输入：<code>{w.assignment.label}</code>
            <span className="tb-witness-index">（输入组 #{w.assignmentIndex}）</span>
          </p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭见证">
          关闭
        </button>
      </div>

      <div className={`tb-ref-check ${ref.matched ? 'is-ok' : 'is-bad'}`}>
        {ref.matched ? (
          <>✓ 父任务参考机重跑核对通过：全新实例按同一输入执行 {ref.steps} 条，{ref.checkedSteps} 个步骤快照与最终状态逐字段一致。</>
        ) : (
          <>
            ✗ 参考机核对发现 {ref.mismatches.length} 处不一致：
            <ul>{ref.mismatches.slice(0, 6).map((m, i) => <li key={i}>{m}</li>)}</ul>
          </>
        )}
        <span className="tb-foundby">引擎来源：{w.foundBy.map((x) => (x === 'enumerate' ? '枚举' : '符号')).join(' + ')}</span>
      </div>

      <div className="tb-witness-steps">
        <div className="tb-witness-steps-head">逐步见证（{w.steps.length} 条记录 · 停止原因 {w.stopReason} · 已提交 {w.executedSteps} 条）</div>
        <div className="tb-step-list">
          {w.steps.map((st, i) => (
            <div key={`${st.seq}-${i}`} className={`tb-step ${st.branch ? `is-branch-${st.branch.edge}` : ''}`}>
              <div className="tb-step-head">
                <span className="tb-step-seq">#{i + 1}</span>
                <span className="tb-step-loc">行 {st.line} · PC {st.pc}</span>
                <code className="tb-step-text">{st.text}</code>
                {st.branch ? (
                  <span className={`tb-edge-badge ${st.branch.edge === 'true' ? 'edge-true' : 'edge-false'}`}>
                    {st.branch.edge === 'true' ? '真边跳转' : '假边顺序'} · 判断值 {st.branch.regValue}（0x{hex4(st.branch.regValue)}）
                  </span>
                ) : null}
              </div>
              <div className="tb-step-state">
                {st.after.regs.map((v, r) => (
                  <span key={r} className={`tb-reg-chip ${st.changes.regs.some((c) => c.index === r) ? 'is-changed' : ''}`}>
                    R{r} <b>{hex4(v)}</b>
                  </span>
                ))}
                {st.changes.mem.map((c) => (
                  <span key={c.addr} className="tb-mem-chip is-changed">
                    M[{c.addr}] {hex4(c.from)}→<b>{hex4(c.to)}</b>
                  </span>
                ))}
                {st.op === null ? <span className="tb-fetch-note">{st.text}</span> : null}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="tb-final-state">
        <b>最终状态：</b>
        <span className="tb-reg-line">
          R0={hex4(w.finalState.regs[0])} R1={hex4(w.finalState.regs[1])} R2={hex4(w.finalState.regs[2])} R3={hex4(w.finalState.regs[3])}
          {' · '}PC={w.finalState.pc} · steps={w.finalState.steps} · halted={String(w.finalState.halted)}
        </span>
        {nonzeroMem.length > 0 ? (
          <span className="tb-mem-line">
            {' · '}非零内存：
            {nonzeroMem.slice(0, 16).map((x) => `M[${x.addr}]=${hex4(x.v)}`).join('，')}
            {nonzeroMem.length > 16 ? ` …（共 ${nonzeroMem.length} 格）` : ''}
          </span>
        ) : <span className="tb-mem-line"> · 内存全零</span>}
      </div>

      <div className="tb-witness-actions">
        <button type="button" className="btn btn-run btn-sm" onClick={onLoadDebug}>
          重新装载该见证为新调试初态（重新装载程序 + 应用此输入，PC=0）
        </button>
      </div>
    </div>
  );
}
