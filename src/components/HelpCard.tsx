/** 六条指令的教学参考与虚拟机规则（静态内容，折叠展示）。 */
export function HelpCard() {
  return (
    <details className="help-card" open>
      <summary>指令集与虚拟机规则（点击折叠）</summary>
      <div className="help-body">
        <table className="isa-table">
          <thead>
            <tr>
              <th>指令</th>
              <th>语法</th>
              <th>语义</th>
              <th>PC 变化</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><code>MOV</code></td>
              <td><code>MOV R, 立即数</code></td>
              <td>把 0–65535 的无符号立即数写入 R0–R3</td>
              <td>PC + 1</td>
            </tr>
            <tr>
              <td><code>ADD</code></td>
              <td><code>ADD R, R</code></td>
              <td>目标寄存器 = (R₁ + R₂) mod 65536，低 16 位回绕</td>
              <td>PC + 1</td>
            </tr>
            <tr>
              <td><code>LOAD</code></td>
              <td><code>LOAD R, 地址</code></td>
              <td>从数据内存字面地址 0–255 读 16 位字到寄存器</td>
              <td>PC + 1</td>
            </tr>
            <tr>
              <td><code>STORE</code></td>
              <td><code>STORE 地址, R</code></td>
              <td>把寄存器的 16 位值写入数据内存字面地址 0–255</td>
              <td>PC + 1</td>
            </tr>
            <tr>
              <td><code>JNZ</code></td>
              <td><code>JNZ R, 标签</code></td>
              <td>寄存器非 0 则跳到标签指向的指令下标；为 0 则顺序</td>
              <td>跳转 / PC + 1</td>
            </tr>
            <tr>
              <td><code>HALT</code></td>
              <td><code>HALT</code></td>
              <td>停止执行，PC 保持在本条 HALT，机器态保留</td>
              <td>PC 不变</td>
            </tr>
          </tbody>
        </table>
        <ul className="help-rules">
          <li>四个寄存器 R0–R3 均为无符号 16 位（0–65535，显示为 4 位十六进制）。</li>
          <li>数据内存共 256 个 16 位字，地址 0–255；指令数组只读、独立于数据内存。</li>
          <li>标签声明（<code>name:</code>，可独占一行或跟在指令前）指向下一条指令下标；重复、未定义、跳到数组外都会在装载前按源码行拒绝。</li>
          <li>装载后寄存器与内存全部为零、PC=0；编辑稿与已装载程序分开，修改源码后需重新“装载”才生效。</li>
          <li>若下一次取指 PC 越出指令数组，进入取指错误暂停且不改变机器态。</li>
          <li>快捷键：<kbd>Ctrl/⌘ + Enter</kbd> 运行/继续，<kbd>F10</kbd> 单步，<kbd>Esc</kbd> 暂停。断点在目标指令执行前暂停，继续时只绕过本次断点一次。</li>
        </ul>
      </div>
    </details>
  );
}
