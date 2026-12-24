// 启动本地前端后用 playwright-cli run-code --filename 运行。仅使用浏览器生成的图片和拦截的测试数据。
async page => {
  const base = "http://127.0.0.1:3212";
  const tab = await page.context().newPage();
  tab.setDefaultTimeout(10000);
  try {
    await tab.addInitScript(() => sessionStorage.setItem("studio-batches:theme-test", '["sample"]'));
    await tab.route("**/*", route => {
      const {origin, pathname} = new URL(route.request().url());
      const sample = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150"><rect width="300" height="150" fill="#375571"/><circle cx="120" cy="60" r="35" fill="#fed290"/></svg>';
      if (pathname === "/sample.svg") return route.fulfill({body:sample,contentType:"image/svg+xml",headers:{etag:"sample"}});
      if (origin === base) return route.continue();
      const headers = {"Access-Control-Allow-Origin":base, "Access-Control-Allow-Credentials":"true",
        "Access-Control-Allow-Headers":"*", "Access-Control-Allow-Methods":"GET,POST,OPTIONS"};
      const send = json => route.fulfill({headers, json});
      if (route.request().method() === "OPTIONS") return route.fulfill({headers, status:204});
      if (pathname === "/auth/me") return send({user:{id:"theme-test",name:"测试"}, csrf_token:"test"});
      if (pathname === "/auth/options") return send({first_run:false});
      if (pathname === "/models/available") return send({providers:[]});
      if (pathname === "/image-studio/models") return send({models:[]});
      if (pathname.endsWith("/preview-access")) return send({kind:"image",size_bytes:sample.length,
        revision:"sample",etag:"sample",url:`${base}/sample.svg`,expires_at:Date.now()/1000+300});
      if (pathname === "/image-studio/batches/sample") return send(["a","b"].map(id => ({
        task_id:id, terminal:true, batch:"sample", model_name:"测试模型", files:[{id,path:`${id}.png`}],
        settings:{prompt:"测试图片",size:"1024x1024",quality:"standard",count:1}
      })));
      return send({});
    });
    await tab.emulateMedia({colorScheme:"dark", reducedMotion:"reduce"});
    await tab.goto(`${base}/image-studio`);
    const check = async (selectors, scheme) => {
      const problems = await tab.locator(selectors).evaluateAll((nodes, scheme) => {
        function luminance(rgb) {
          const [r,g,b] = rgb.match(/\d+/g).slice(0,3).map(n => n / 255)
            .map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
          return .2126*r + .7152*g + .0722*b;
        }
        return nodes.flatMap(node => {
          let surface = node;
          while (surface.parentElement && getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)") surface = surface.parentElement;
          const bg = luminance(getComputedStyle(surface).backgroundColor);
          const fg = luminance(getComputedStyle(node).color);
          const ratio = (Math.max(bg,fg)+.05)/(Math.min(bg,fg)+.05);
          return (bg < .5) !== (scheme === "dark") || ratio < 4.5 ? [`${node.className || node.tagName}: ${ratio.toFixed(2)}:1`] : [];
        });
      }, scheme);
      if (problems.length) throw Error(`${scheme} 背景或文字对比度异常：${problems.join(", ")}`);
    };
    const verify = async (name, selectors) => {
      for (const width of [1440,375]) {
        await tab.setViewportSize({width,height:900});
        for (const colorScheme of ["dark","light"]) {
          await tab.emulateMedia({colorScheme});
          await check(selectors, colorScheme);
          if (colorScheme === "dark") await tab.screenshot({path:`output/${name}-${width}-dark.png`});
        }
      }
    };
    await tab.locator("#studio-edit:enabled").waitFor();
    await tab.locator(".studio-sources input[type=file]:not([multiple])").evaluate(async input => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#375571";
      ctx.fillRect(0,0,300,150);
      ctx.fillStyle = "#fed290";
      ctx.beginPath();
      ctx.arc(120,60,35,0,Math.PI*2);
      ctx.fill();
      const transfer = new DataTransfer();
      transfer.items.add(new File([await new Promise(resolve => canvas.toBlob(resolve))],"test.png",{type:"image/png"}));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await tab.getByRole("button",{name:"画笔"}).click();
    await tab.getByLabel("不透明度").waitFor();
    await verify("editor", ".modal-fullscreen, .editor-bar, .editor-tools, .editor-panel label, .editor-zoom, .editor-stage");
    await tab.keyboard.press("Escape");
    await tab.locator(".studio-star").first().click();
    await tab.locator(".studio-star").last().click();
    await tab.locator("#studio-compare").click();
    await tab.locator(".studio-comparison img").nth(1).waitFor();
    await verify("compare", ".modal-fullscreen, .studio-comparison, .studio-caption, .studio-meta, .studio-actions");
  } finally { await tab.close(); }
}
