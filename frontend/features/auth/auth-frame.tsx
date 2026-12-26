import { ThemeMenu } from "../../components/ui/theme";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pause, Play } from "lucide-react";
import { Tooltip } from "../../components/ui/tooltip";
import { BrandMark } from "../../components/ui/brand-mark";
import { mountFolio } from "./folio";

function AuthFolio({ page }: { page: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const book = useRef<ReturnType<typeof mountFolio> | null>(null);
  const initial = useRef(page);
  const [paused, setPaused] = useState(false);
  const label = paused ? "播放动画" : "暂停动画";
  useEffect(() => {
    const node = canvas.current;
    const ctx = node?.getContext("2d");
    if (!node || !ctx) return;
    const folio = mountFolio(node, ctx, initial.current);
    book.current = folio;
    return () => { folio.dispose(); book.current = null; };
  }, []);
  useEffect(() => book.current?.turn(page), [page]);
  useEffect(() => book.current?.pause(paused), [paused]);

  return <>
    <canvas ref={canvas} aria-hidden="true" />
    <Tooltip content={label}>
      <button className="auth-motion" aria-label={label} type="button" onClick={() => setPaused(!paused)}>
        {paused ? <Play size={16} /> : <Pause size={16} />}
      </button>
    </Tooltip>
  </>;
}

export function AuthFrame({ children, page = 0 }: { children: ReactNode; page?: number }) {
  return <main className="auth-screen">
    <div className="auth-theme"><ThemeMenu /></div>
    <aside className="auth-intro">
      <Link className="auth-brand" href="/"><BrandMark /><span>有谱</span></Link>
      <h1>让每一次提问，<span>都有上文。</span></h1>
      <AuthFolio page={page} />
    </aside>
    <section className="auth-form-region">{children}</section>
    <footer className="auth-filing">
      <span>杭州时代后浪人工智能科技有限公司</span>
      <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">浙ICP备2026097781号-4</a>
    </footer>
  </main>;
}
