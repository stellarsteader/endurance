import { useContext, createContext, useLayoutEffect, useRef, type ReactNode } from "react";

export const StreamingTurn = createContext(false);

export function StreamingBlock({ active, children }: { active: boolean; children: ReactNode }) {
  const live = useContext(StreamingTurn) && active;
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const outer = box.current;
    const inner = outer?.firstElementChild;
    if (!live || !outer || !inner) return;
    let peak = 0;
    let width: number | undefined;
    const measure = () => {
      const rect = inner.getBoundingClientRect();
      if (!rect.width) return;
      peak = Math.max(width === rect.width ? peak : 0, rect.height);
      width = rect.width;
      outer.style.minHeight = `${peak}px`;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(inner);
    return () => {
      observer.disconnect();
      outer.style.removeProperty("min-height");
    };
  }, [live]);
  return <div data-writing={live ? "" : undefined} ref={box}>{children}</div>;
}
