import { useEffect, useRef, useState } from 'react';
import { Studio } from '../vm/studio';

/**
 * 拿到进程内唯一的 Studio 控制器。
 * 控制器自身是框架无关的事件源；这里用 rAF 合并高频运行时的通知，
 * 每帧最多触发一次 React 重渲染（单步/装载等动作下一帧即反映）。
 */
export function useStudio(): Studio {
  const ref = useRef<Studio | null>(null);
  if (ref.current === null) {
    ref.current = new Studio();
  }
  const studio = ref.current;
  const [, setTick] = useState(0);

  useEffect(() => {
    let raf = 0;
    const unsubscribe = studio.subscribe(() => {
      if (raf !== 0) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setTick((t) => t + 1);
      });
    });
    return () => {
      unsubscribe();
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [studio]);

  return studio;
}
