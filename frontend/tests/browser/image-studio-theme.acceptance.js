// 启动本地前端后用 playwright-cli run-code --filename 运行。仅使用浏览器生成的图片和拦截的测试数据。
async page => {
  const base = new URL(page.url()).origin;
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base)) throw Error("请先打开本地前端");
  const tab = await page.context().newPage();
  tab.setDefaultTimeout(10000);
  try {
    await tab.addInitScript(() => {
      localStorage.removeItem("youpu-theme");
    });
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
      if (pathname === "/conversations") return send({items:[],next_cursor:null});
      if (pathname === "/models/available") return send({providers:[]});
      if (pathname === "/image-studio/models") return send({models:[]});
      if (pathname.endsWith("/preview-access")) return send({kind:"image",size_bytes:sample.length,
        revision:"sample",etag:"sample",url:`${base}/sample.svg`,expires_at:Date.now()/1000+300});
      if (pathname === "/image-studio/batches") return send({next_offset:null, items:["a","b"].map(id => ({
        task_id:id, terminal:true, batch:"sample", model_name:"测试模型", files:[{id,path:`${id}.png`}],
        settings:{prompt:"测试图片",size:"1024x1024",quality:"standard",count:1,references:[]}
      }))});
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
    await tab.getByRole("slider",{name:"不透明度"}).waitFor();
    await verify("editor", ".modal-fullscreen, .editor-bar, .editor-tools, .editor-panel label, .editor-zoom, .editor-stage");
    const click = name => tab.getByRole("button",{name,exact:true}).click();
    if (await tab.locator(".editor-bar").evaluate(el => el.scrollWidth > el.clientWidth)) throw Error("窄屏顶栏溢出");
    await click("更多");
    await click("外观：跟随系统");
    await tab.getByRole("option", {name:"深色", exact:true}).click();
    await check(".editor-bar,.editor-panel","dark");
    await click("更多");
    await click("外观：深色");
    await tab.getByRole("option", {name:"跟随系统", exact:true}).click();
    await click("更多");
    await click("属性面板");
    await tab.locator(".editor-panel").waitFor({state:"hidden"});
    await tab.keyboard.press("b");
    const number = tab.getByLabel("粗细数值");
    await number.fill("42");
    await number.press("Escape");
    if (await number.inputValue() !== "12") throw Error("取消数值输入未恢复");
    await number.fill("18");
    await number.press("Enter");
    if (await tab.getByRole("slider",{name:"粗细"}).inputValue() !== "18") throw Error("粗细不同步");
    const box = await tab.locator(".upper-canvas").boundingBox();
    await tab.mouse.move(box.x+20,box.y+20);
    await tab.mouse.down();
    await tab.mouse.move(box.x+80,box.y+40,{steps:10});
    await tab.mouse.up();
    await click("撤销");
    await tab.locator('.editor-bar [aria-label="重做"]:enabled').waitFor();
    for (const width of [1440,375]) {
      await tab.setViewportSize({width,height:900});
      const words = tab.getByLabel("文字内容");
      const font = tab.getByRole("combobox",{name:"字体"});
      const stage = tab.locator(".upper-canvas");
      const expectWords = async value => {
        if (await words.inputValue() !== value) throw Error(`文字未同步为 ${value}`);
      };
      const checkTool = name => tab.locator(`.editor-tools [aria-label="${name}"][aria-pressed=true]:enabled`).waitFor();
      // 短文本末端可能在画布中心左侧，点中文字内部。
      const clickText = async () => {
        const rect = await stage.boundingBox();
        await stage.click({position:{x:rect.width*.43,y:rect.height/2}});
      };
      await stage.focus();
      await tab.keyboard.press("t");
      await words.selectText();
      await tab.keyboard.type("studio");
      await words.press("Enter");
      await click("撤销");
      await checkTool("文字");
      await clickText();
      await expectWords("双击编辑文字");
      await click("重做");
      await checkTool("文字");
      const frame = await stage.boundingBox();
      await stage.dblclick({position:{x:frame.width*.43,y:frame.height/2}});
      await tab.locator('.modal-fullscreen textarea:focus').waitFor();
      await tab.keyboard.press("Control+a");
      await tab.keyboard.insertText("山湖暮色");
      await expectWords("山湖暮色");
      await tab.keyboard.press("Escape");
      await checkTool("选择");
      await click("撤销");
      await clickText();
      await expectWords("studio");
      await click("重做");
      await clickText();
      await expectWords("山湖暮色");
      await font.selectOption("serif");
      await tab.getByLabel("字号数值").fill("24");
      await tab.getByLabel("字号数值").press("Enter");
      await click("#F68A75");
      await tab.getByLabel("不透明度数值").fill("70");
      await tab.getByLabel("不透明度数值").press("Enter");
      await click("文字");
      if (await font.inputValue() !== "sans-serif") throw Error("新文字未使用默认字体");
      await words.fill("第二段");
      await words.press("Escape");
      await checkTool("选择");
      await clickText();
      await expectWords("第二段");
      await click("删除对象");
      await clickText();
      await expectWords("山湖暮色");
      if (await font.inputValue() !== "serif" || await tab.getByLabel("字号数值").inputValue() !== "24" ||
          await tab.getByLabel("色值").inputValue() !== "#F68A75" || await tab.getByLabel("不透明度数值").inputValue() !== "70") {
        throw Error("重新选中文字后样式丢失");
      }
      await tab.screenshot({path:`output/editor-text-${width}.png`});
      await click("删除对象");
    }
    const surface = tab.locator(".upper-canvas");
    const readCanvas = () => tab.locator(".lower-canvas").evaluate(async canvas => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return canvas.toDataURL();
    });
    const original = await readCanvas();
    const checkImage = async (clean, action) => {
      await tab.locator('.editor-stage[aria-busy="false"]').waitFor();
      const pixels = await readCanvas();
      if ((pixels === original) !== clean) throw Error(`${action}后画布内容错误`);
    };
    await click("文字");
    const content = tab.getByLabel("文字内容");
    await content.fill("删除测试");
    await content.press("Home");
    await content.press("Delete");
    if (await content.inputValue() !== "除测试") throw Error("输入时 Delete 应只删除字符");
    await content.press("Escape");
    await tab.keyboard.press("Delete");
    await checkImage(true,"结束输入并按 Delete");
    for (const kind of ["文字","矩形","椭圆","直线","箭头","笔迹"]) {
      if (kind === "笔迹") {
        await click("画笔");
        const rect = await surface.boundingBox();
        const x = rect.x + rect.width/2, y = rect.y + rect.height/2;
        await tab.mouse.move(x-35,y);
        await tab.mouse.down();
        await tab.mouse.move(x+35,y,{steps:8});
        await tab.mouse.up();
      } else {
        if (kind !== "文字") await click("形状");
        await click(kind);
      }
      await click("橡皮擦");
      await checkImage(false,`添加${kind}`);
      await surface.click();
      await checkImage(true,`擦除${kind}`);
      await click("撤销");
      await checkImage(false,`撤销擦除${kind}`);
      await tab.keyboard.press("v");
      await surface.click();
      await tab.keyboard.press("Delete");
      await checkImage(true,`Delete 删除${kind}`);
      await click("撤销");
      await checkImage(false,`撤销删除${kind}`);
      await click("重做");
      await checkImage(true,`重做删除${kind}`);
    }
    await tab.setViewportSize({width:1440,height:900});
    await click("形状");
    await click("矩形");
    await click("橡皮擦");
    const rectangle = await readCanvas();
    await click("文字");
    await click("橡皮擦");
    await surface.click();
    if (await readCanvas() !== rectangle) throw Error("应只擦除顶层文字");
    await surface.click();
    await surface.click();
    await tab.keyboard.press("Delete");
    await checkImage(true,"连续擦除并点击原图");
    await click("旋转");
    for (const [action,width,x,y] of [["向右旋转",150,90,120],["向右旋转",300,180,90],["水平翻转",300,120,90],
      ["垂直翻转",300,120,60],["向左旋转",150,60,180],["撤销",300,120,60],["重做",150,60,180]]) {
      await click(action);
      await tab.locator(`.editor-stage canvas.lower-canvas[width="${width}"][height="${450-width}"]`).waitFor();
      await tab.locator('.editor-tools [aria-label="旋转"][aria-pressed=true]:enabled').waitFor();
      // 按色块重心校验方向，单看宽高无法区分左转、右转和镜像。
      await tab.waitForFunction(([x,y]) => {
        const canvas = document.querySelector(".editor-stage canvas.lower-canvas");
        const pixels = canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
        let sx=0, sy=0, count=0;
        for (let i=0;i<pixels.length;i+=4) {
          if (pixels[i] < 200) continue;
          sx += (i/4) % canvas.width;
          sy += Math.floor(i/4/canvas.width);
          count++;
        }
        return count > 3000 && Math.abs(sx/count-x)<2 && Math.abs(sy/count-y)<2;
      },[x,y]);
    }
    await click("向右旋转");
    const download = tab.waitForEvent("download");
    await click("下载");
    if ((await download).suggestedFilename() !== "test-编辑.png") throw Error("导出文件名错误");
    await click("对比原图");
    await tab.getByAltText("原图",{exact:true}).waitFor();
    await click("返回编辑");
    await click("裁剪");
    await click("1:1");
    await tab.keyboard.press("Delete");
    await click("应用裁剪");
    await tab.locator('.editor-tools [aria-label="选择"][aria-pressed=true]').waitFor();
    const canvas = tab.locator(".editor-stage canvas.lower-canvas");
    if (!(await canvas.evaluate(el => el.width === el.height && el.width < 150))) throw Error("裁剪尺寸错误");
    tab.once("dialog",d => d.accept());
    await tab.keyboard.press("Escape");
    await tab.locator(".studio-star").first().click();
    await tab.locator(".studio-star").last().click();
    await tab.locator("#studio-compare").click();
    await tab.locator(".studio-comparison img").nth(1).waitFor();
    await verify("compare", ".modal-fullscreen, .studio-comparison, .studio-caption, .studio-meta, .studio-actions");
  } finally { await tab.close(); }
}
