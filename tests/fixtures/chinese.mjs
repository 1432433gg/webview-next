import { createServer } from "node:http";

export function chineseSite() {
  return createServer((req, res) => {
    const search = req.url === "/search";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><style>body{font:24px sans-serif}</style>
      <nav><button>下一页</button></nav><h1>閱讀</h1>
      <aside>广告</aside><main aria-busy="true">加载中…</main>
      <script>
      setTimeout(() => {
        const m=document.querySelector('main');
        m.removeAttribute("aria-busy");
        m.innerHTML=${JSON.stringify(search ? '<a href="/book">简体书名與繁體書名</a>' : '<p>春风吹过山谷，遠方燈火漸明。</p>')};
      }, 850)
      </script>`);
  });
}
