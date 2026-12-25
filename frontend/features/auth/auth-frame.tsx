import { ThemeMenu } from "../../components/ui/theme";
import Link from "next/link";
import type { ReactNode } from "react";

export function AuthFrame({ children }: { children: ReactNode }) {
  return <main className="auth-screen">
    <div className="auth-theme"><ThemeMenu /></div>
    <aside className="auth-intro">
      <Link className="auth-brand" href="/"><span className="brand-mark"><img src="/icon.svg" alt="" /></span><span>有谱</span></Link>
      <div className="auth-intro-copy">
        <h1>让每一次提问，<br />都有上文。</h1>
        <p>从知识库中查找依据，整理内容，并生成可以继续使用和交付的成果。</p>
      </div>
      <div className="auth-intro-meta"><span>可追溯引用</span><span>个人知识管理</span><span>智能检索</span></div>
    </aside>
    <section className="auth-form-region">{children}</section>
    <footer className="auth-filing">
      <span>杭州时代后浪人工智能科技有限公司</span>
      <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">浙ICP备2026097781号-4</a>
    </footer>
  </main>;
}
