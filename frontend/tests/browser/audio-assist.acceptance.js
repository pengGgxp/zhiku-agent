async (page, base = "http://127.0.0.1:3286", samples = []) => {
  const conversation = { id: "existing", title: "城市声音采集", updated_at: "2026-12-01T00:00:00Z", revision: 1,
    active_request_id: null, knowledge_bases: [], skill_ids: [], mcp_server_ids: [], messages: [
      { id: "before", role: "user", sequence: 1, content: "上一期的片头", status: "completed", citations: [], traces: [],
        work_reference: { kind: "audio", work_id: "second", version: 2 } },
    ] };
  const work = { work_id: "first", title: "树荫下的城市", version: 3, tasks: [], segments: {
    intro: { position: 0, voice_id: "v0", model_id: "flash", text: "城市里的树，究竟能让夏天凉快多少？今天，我们从一条有树荫的街道说起。" },
    detail: { position: 1, voice_id:"v0",model_id:"flash", text: "树冠挡住了直射的阳光，叶片里的水分蒸发时，也会带走周围的热量。" },
    end: {position:2,voice_id:"v0",model_id:"flash",text:"比起某一处树荫的大小，步行路线上的遮阴是否连续，更能影响行人的感受。"},
  } };
  Object.entries(work.segments).forEach(([segment, row], i) => {
    if (!samples[i]) return;
    row.candidate_id = `test-${i}`;
    work.tasks.push({ task_id: row.candidate_id, terminal: true, status: "completed",
      request: { segment, text: row.text, operation: "generate" }, download_url: `/audio/tasks/test-${i}/content` });
  });
  let created = 0;
  const sends = [];
  await page.unrouteAll();
  const recording = {name:"访谈.wav",path:"访谈.wav",kind:"file",size_bytes:2048,
    content_type:"audio/wav",source:"resource_upload",updated_at:"2026-12-01T00:00:00Z"};
  let cloned, registered=false;
  const cloneCalls=[];
  await page.context().route(`${base}/api/**`, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice(4);
    const clip = path.match(/^\/audio\/tasks\/test-(\d+)\/content$/);
    if (clip) return route.fulfill({contentType:"audio/wav",body:samples[+clip[1]],
      headers: new URL(request.url()).searchParams.has("inline") ? {} : {"Content-Disposition":"attachment; filename=audio.wav"}});
    const send = json => route.fulfill({ json });
    if(path==="/resources/recording/download" && samples.length)
      return route.fulfill({contentType:"audio/wav",body:samples[0]});
    if(path==="/audio/voices" && request.method()==="POST" && request.postDataJSON().action==="reference"){
      const item=request.postDataJSON();
      if(!request.headers()["idempotency-key"])throw Error("复刻保存缺少幂等请求键");
      if(!item.authorized || item.revision!=="r1")throw Error("未确认录音授权或版本");
      cloned={voice_id:"clone",kind:"clone",name:item.name,rate:1,pitch:1,sample:"/audio/tasks/test-0/content"};
      return send(cloned);
    }
    if (path === "/resources/browse") {
      const query = new URL(request.url()).searchParams.get("q") || "";
      return send({items:recording.name.includes(query)?[recording]:[],mode:"oss",
        breadcrumbs:[{name:"我的资源",path:""}],has_more:false});
    }
    if (path === "/resources/by-path/file/link") return send({...recording,id:"recording",revision:"r1"});
    if (path === "/auth/me") return send({ user: { id: "test", name: "本地测试", email: "test@example.invalid" }, csrf_token: "fixture" });
    if (path === "/audio/works/first") return send(work);
    if (path === "/audio/script" && request.method() === "PUT") {
      const { work_id, version, lines } = request.postDataJSON();
      if (work_id !== "first" || version !== work.version) return route.fulfill({status:409,json:{detail:"版本已变化"}});
      for (const row of lines) Object.assign(work.segments[row.segment],row);
      work.version++;
      return send(work);
    }
    if (path === "/audio/works/second") return send({ ...work, title: "夏日来信", work_id: "second", version: 2 });
    if (path === "/audio/works") return send({ items: [work.title,"用户访谈计划 · 周会","离岛的最后一班船","晚风里的书店","雨后的第一班车","春日漫游指南"].map((title,i)=>({
      title,work_id:i?`work${i}`:"first",version:work.version,segment_count:3,adopted_count:i<3?3:0,updated_at:conversation.updated_at,
    })), next_offset: null });
    if (path === "/audio/voices") return send({
      models: ["flash", "plus"].map(id => ({ id, name: `qwen-audio-3.1-tts-${id}`, design:id==="plus", instant: id === "flash",
        prices: { ...(id==="plus"?{voice_cloning:{specs:[{key:"created:voices",unit_size:1,credits_per_unit:"3"}]}}:{}),speech_synthesis: { specs: [
          { key: "input:tokens", unit_size: 1000, credits_per_unit: "0.15" },
          { key: "output:tokens", unit_size: 1000, credits_per_unit: "1.2" }] } } })),
      voices: ["龙安灵心", "龙安欢", "龙安风悦","清晨旁白","深夜电台","晚风来信"].map((name, i) => ({ name, voice_id: `v${i}`,
        kind: i<3?"preset":i===3?"clone":"design", models: { flash: "preset", plus: "preset" }, rate: 1, pitch: 1 }))
        .concat(cloned?[{...cloned,models:{plus:registered?"ready":"register"}}]:[]),
    });
    if (path === "/models/available") return send({ default_model_id: "model", models: [
      { id: "model", name: "验收模型", version: 1, capabilities: ["chat"], prices: {}, available: true,
        supports_tools: true, context_capacity: 128000, max_output_tokens: 4000 }] });
    if (path === "/conversations" && request.method() === "POST") {
      created++;
      return send({ ...conversation, id: "new", messages: [] });
    }
    if (path === "/conversations") return send({ items: [conversation], next_cursor: null });
    if (path === "/conversations/existing") return send(conversation);
    if (path === "/conversations/new") return send({ ...conversation, id: "new", messages: [] });
    if (path.endsWith("/messages")) {
      sends.push(request.postDataJSON());
      if (path === "/conversations/new/messages") return send({ request_id: "submitted" });
      return route.fulfill({ status: 409, json: { detail: "测试版本冲突" } });
    }
    if (path.endsWith("/events")) {
      const change = { name: "save_audio_script", call_id: "write", status: "completed",
        work_change: { kind: "audio", work_id: "second", version: 2, created: true } };
      const done = { id: "answer", role: "assistant", sequence: 2, content: "完成", status: "completed", citations: [], traces: [] };
      return route.fulfill({ contentType: "text/event-stream",
        body: `event: tool_result\ndata: ${JSON.stringify(change)}\n\nevent: done\ndata: ${JSON.stringify(done)}\n\n` });
    }
    if (path.endsWith("/context")) return send({ status: "idle", capacity: 128000, estimated_input_tokens: 500, output_reserve: 4000 });
    if (["/knowledge-bases", "/agent/mcp", "/agent/skills"].includes(path)) return send([]);
    return send({});
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1360, height: 850 });
  await page.goto(`${base}/audio-studio?work=first`);
  await page.evaluate(() => {
    localStorage.setItem("work-scene:test:existing", JSON.stringify({ layout: "hidden", active: 0,
      tabs: [{ kind: "audio", id: "second", title: "夏日来信" }] }));
    localStorage.removeItem("work-scene:test:new");
    sessionStorage.removeItem("rag-chat-draft:test:new");
    sessionStorage.setItem("rag-chat-draft:test:existing", JSON.stringify({ text: "未发的草稿" }));
  });
  const button = name => page.getByRole("button", { name, exact: true });
  const progress = page.getByRole("slider",{name:"播放进度"});
  const screenshot = name => page.screenshot({ path: `playwright/${name}.png`, animations: "disabled", style:"nextjs-portal{display:none}" });
  if(samples.length) {
    const duo={work_id:"duo",title:"海的那边",segments:{},tasks:[],version:1};
    const api=`${base}/api/audio`;
    const mocks={
      "works/duo":()=>duo,
      voices:()=>({models:[],dialogues:[{id:"next",max_references:3,prices:{speech_synthesis:{specs:[
        {key:"input:tokens",unit_size:1000,credits_per_unit:"1"},{key:"output:tokens",unit_size:1000,credits_per_unit:"2"}]}}}],
        voices:["清晨旁白","夏日来信","南山"].map((name,i)=>({name,voice_id:`sample${i}`,kind:"clone",dialogue:true,
          sample:`/audio/tasks/test-${i}/content`,models:{}}))}),
      script:body=>{
        for(const row of body.lines)duo.segments[row.segment]=row;
        duo.version++;
        return duo;
      },
      tasks:body=>{
        if(!body.whole_script||body.model_id!=="next"||body.version!==duo.version ||
            Object.values(duo.segments).some(r=>r.voice_id!==(r.role==="小满"?"sample0":"")))throw Error("对白角色映射错误");
        const take={task_id:"dialogue",request:{...body,dialogue:{cast:{"小满":"sample0","阿屿":""},roles:Object.values(duo.segments).map(r=>r.role)}},
          status:"completed",terminal:true,download_url:"/audio/tasks/test-1/content"};
        if(!duo.tasks.length){
          take.task_id="timeout";
          take.status="uncertain";
          take.error="生成结果待核对，重试仅查询原请求";
          delete take.download_url;
        }
        duo.tasks.push(take);duo.version++;return take;
      },
    };
    for(const [path,reply] of Object.entries(mocks))await page.route(`${api}/${path}`,route=>
      route.fulfill({json:reply(route.request().postDataJSON())}));
    await page.goto(`${base}/audio-studio`);
    const manuscript=page.getByRole("textbox",{name:"文字配音"});
    await manuscript.fill("序言");
    await button("导入文稿").press("Enter");
    await page.getByRole("menuitem",{name:"从已有文件选择"}).click();
    await page.getByRole("dialog",{name:"选择文稿"}).waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".sound-upload:focus").waitFor();
    await button("导入文稿").click();
    const [chooser]=await Promise.all([page.waitForEvent("filechooser"),
      page.getByRole("menuitem",{name:"从本机选择"}).click()]);
    await chooser.setFiles({name:"正文.txt",mimeType:"text/plain",buffer:Buffer.from("第一段\n第二段")});
    await page.waitForFunction(()=>document.querySelector(".narration textarea")?.value==="序言\n第一段\n第二段");
    await manuscript.fill("");
    await page.locator(".narration-mode").click();
    await page.getByRole("option",{name:"多人对白"}).click();
    await page.getByRole("textbox",{name:"多人对白"}).fill("小满：你说，海的那边是什么？\n阿屿：还是海吧。怎么突然问这个？\n小满：小时候，我往海里扔过一只漂流瓶。\n阿屿：写了什么？\n小满：写的是……要是有人捡到，记得给我回信。\n阿屿：那你看，今天的潮水，像不像一封回信？");
    await button("分配角色").click();
    const role=button("给小满换声").first();
    await role.click();
    await page.locator(".au-search input:focus").waitFor();
    await button("用此声音").first().hover();
    await screenshot("duo-picker");
    await page.keyboard.press("Escape");
    await page.locator(".dialogue-lines button:focus").waitFor();
    await role.press("Enter");
    await button("试听清晨旁白").click();
    await button("用此声音").first().click();
    await page.locator(".dialogue-cast").getByText("清晨旁白").waitFor();
    await page.locator(".dialogue-submit summary").click();
    await page.getByText(/输入 Token 1 积分/).waitFor();
    await page.locator(".dialogue-submit summary").click();
    await screenshot("duo-ready");
    await button("编辑剧本").click();
    await page.getByLabel("第 1 句台词").fill("你说，海的那边是什么呢？");
    await screenshot("duo-edit");
    await button("添加台词").click();
    await page.getByLabel("第 7 句角色").fill("旁白");
    await page.getByLabel("第 7 句台词").fill("远处传来了海浪声。");
    await button("完成编辑").click();
    await page.getByText("3 个角色 · 7 句").waitFor();
    await screenshot("duo-three");
    await button("编辑剧本").click();
    await page.getByLabel("第 7 句角色").fill("阿屿");
    await button("完成编辑").click();
    await page.setViewportSize({width:390,height:844});
    await screenshot("duo-phone");
    await role.click();
    await page.locator(".au-search input:focus").waitFor();
    await screenshot("duo-sheet");
    await button("创建声音").click();
    if(await page.evaluate(async()=>navigator.mediaDevices && window.AudioWorkletNode &&
        (await navigator.permissions.query({name:"microphone"}).catch(()=>null))?.state==="granted")){
      await button("开始录音").click();
      await page.getByText(/录音中 · 0:01/).waitFor();
      await button("结束录音").click();
      await page.locator(".clone-page .sound-peaks").waitFor();
      await screenshot("duo-mic");
      await button("重新选择").click();
    }
    await page.locator(".clone-page input[type=file]").setInputFiles({name:"试音.wav",mimeType:"audio/wav",buffer:samples[0]});
    await button("保存并用于对白").waitFor();
    if(await button("保存并用于对白").isEnabled())throw Error("未授权选择样音");
    await screenshot("duo-create");
    await button("返回声音库").click();
    await page.locator(".au-search input").waitFor();
    await page.keyboard.press("Escape");
    await page.setViewportSize({width:1360,height:850});
    await button("生成对白").click();
    const regenerate=button("重新生成对白");
    await regenerate.waitFor();
    await page.reload();
    await regenerate.hover();
    await page.keyboard.press("Tab");
    await regenerate.focus();
    if(await button("核对原任务").count()||duo.tasks.length!==1)throw Error("对白错误恢复");
    await screenshot("duo-recover");
    await button("编辑剧本").click();
    await button("完成编辑").click();
    await page.setViewportSize({width:390,height:844});
    await regenerate.scrollIntoViewIfNeeded();
    await screenshot("duo-recover-mobile");
    await page.setViewportSize({width:1360,height:850});
    await regenerate.press("Enter");
    await page.getByText("第 1 次录音",{exact:true}).waitFor();
    await page.locator(".sound-peaks").waitFor();
    await button("播放").click();
    await screenshot("duo-play");
    await page.reload();
    await button("返回换声").click();
    await page.locator(".dialogue-cast").getByText("清晨旁白").waitFor();
    if(duo.tasks.length!==2)throw Error("对白重复提交");
    for(const path of Object.keys(mocks))await page.unroute(`${api}/${path}`);
    await page.goto(`${base}/audio-studio?work=first`);
  }
  const focused = async locator => {
    await locator.waitFor();
    await page.waitForFunction(el => document.activeElement === el, await locator.elementHandle(), {timeout:2000});
  };
  await button("配音设置").click();
  await button("应用到全部段落").waitFor();
  await page.keyboard.press("Escape");
  await focused(button("配音设置"));
  await button("第 1 段设置").press("Enter");
  await focused(page.getByPlaceholder("可选"));
  const modelButton = button("模型：qwen-audio-3.1-tts-flash");
  await modelButton.press("Enter");
  await focused(page.getByRole("option", { selected: true }));
  await page.getByRole("option",{selected:false}).first().hover();
  await focused(page.getByRole("option", { selected:true }));
  await screenshot("model-hover");
  await page.mouse.move(1,1);
  await page.keyboard.press("ArrowDown");
  await focused(page.getByRole("option", { selected:false }).first());
  if (!await page.getByRole("option",{selected:true}).getByText("qwen-audio-3.1-tts-flash").count()) throw Error("方向键修改了已选模型");
  await screenshot("models");
  await page.keyboard.press("Escape");
  await focused(modelButton);
  await screenshot("settings");
  await button("龙安灵心").press("Enter");
  const searchVoice = page.getByLabel("搜索声音");
  await focused(searchVoice);
  await searchVoice.fill("不存在的音色");
  await page.getByText(/没找到匹配的声音/).waitFor();
  if (await page.locator(".sound-settings").isVisible()) throw Error("选择声音时露出底层配音设置");
  await screenshot("voice-empty");
  await button("创建声音").press("Enter");
  await focused(button("开始录音"));
  await button("声音设计").press("Enter");
  await page.getByLabel("声音描述").waitFor();
  await page.keyboard.press("Escape");
  await focused(button("创建声音"));
  await page.keyboard.press("Escape");
  await focused(button("龙安灵心"));
  await page.keyboard.press("Escape");
  await focused(button("第 1 段设置"));
  const script = page.getByLabel("第 2 段文稿");
  const long = "树荫挡住了直射的阳光，叶片蒸发也会带走热量。\n\n沿着这条街走下去，你会发现每个路口都有不一样的声音。\n\n".repeat(4);
  await script.fill(long);
  await script.press("Control+Home");
  await screenshot("paragraph");
  await button("第 1 段设置").click();
  await button("龙安灵心").click();
  await button("已选用").waitFor();
  await screenshot("voices");
  await page.setViewportSize({ width: 390, height: 844 });
  await screenshot("voices-mobile");
  await button("用此声音").first().click();
  await focused(button("龙安欢"));
  await screenshot("settings-mobile");
  if (await script.inputValue() !== long || !page.url().endsWith("?work=first")) throw Error("切换声音丢失草稿");
  await page.evaluate(() => localStorage.removeItem("script:test:first"));
  await page.setViewportSize({ width: 1360, height: 850 });
  await page.reload();
  await button("选择第 2 段").click();
  if (samples.length) {
    await progress.waitFor();
    await button("播放").click();
    await button("暂停第 1 段").waitFor();
    await page.waitForFunction(() => Number(document.querySelector(".sound-peaks input")?.value) > 1);
    if (await button("选择第 2 段").getAttribute("aria-pressed") !== "true") throw Error("播放改变了文稿选区");
    await screenshot("playing");
    await button("暂停第 1 段").click();
    await button("播放").waitFor();
    await button("试听第 2 段").click();
    await button("暂停第 2 段").waitFor();
    await button("暂停").click();
    await button("试听第 2 段").waitFor();
  }
  if (await page.locator(".chat-main").count()) throw Error("独立创作加载了对话");
  await screenshot("studio");
  await page.setViewportSize({width:390,height:844});
  await screenshot("studio-mobile");
  await page.setViewportSize({width:1360,height:850});
  await button("Agent 协助 第 2 段").click();
  await button("选择已有对话").click();
  await page.locator("[data-search-result]").first().click();
  const input = page.getByRole("textbox", { name: "发送消息" });
  await page.getByText("上一期的片头").waitFor();
  if (!await input.isVisible()) throw Error("交接后输入框未显示");
  if (await input.inputValue() !== "未发的草稿") throw Error("未恢复会话草稿");
  await page.locator(".work-reference button").first().click();
  await button("树荫下的城市").waitFor();
  await button("打开音频作品").click();
  await button("夏日来信").waitFor();
  await button("树荫下的城市").click();
  await button("选择第 1 段").click();
  const bar = await page.locator(".work-toolbar").boundingBox();
  const editor = await page.locator(".work-editor").boundingBox();
  if (!bar || !editor || bar.x !== editor.x || bar.width !== editor.width) throw Error("标签栏没有贴合右侧作品区");
  await screenshot("split");
  const divider=page.getByRole("separator",{name:"调整对话与作品宽度"});
  const bounds=await page.locator(".work-surface").boundingBox();
  async function dragTo(x){
    const handle=await divider.boundingBox();
    await page.mouse.move(handle.x+5,handle.y+90);
    await page.mouse.down();
    await page.mouse.move(bounds.x+x,handle.y+90,{steps:12});
    await page.mouse.up();
  }
  await dragTo(480);
  await dragTo(15);
  await button("退出完整视图").click();
  if(Math.abs((await divider.boundingBox()).x+5-bounds.x-480)>3)throw Error("未恢复拖动宽度");
  await button("进入完整视图").click();
  await screenshot("full");
  await dragTo(415);
  await button("新建标签").click();
  await page.getByRole("textbox",{name:"文字配音"}).fill("新标签草稿");
  await button("树荫下的城市").click();
  await button("声音创作").click();
  await page.waitForFunction(() => document.querySelector('textarea[aria-label="文字配音"]')?.value === "新标签草稿");
  await button("关闭 声音创作").click();
  await button("隐藏标签页").click();
  await button("显示标签页").click();
  await button("进入完整视图").click();
  await page.reload();
  await page.locator('.work-surface[data-layout="floating"]').waitFor();
  await button("树荫下的城市").waitFor();
  await button("夏日来信").waitFor();
  if (await page.locator(".work-tabs > div").count() !== 2) throw Error("标签没有恢复");
  await page.setViewportSize({ width: 390, height: 844 });
  if (samples.length) await progress.waitFor();
  await screenshot("mobile");
  await button("隐藏标签页").click();
  if (created || sends.length) throw Error("提前创建或发送");
  await button("发送问题").click();
  await page.getByText("测试版本冲突").first().waitFor();
  if (sends[0].work_reference.segment !== "detail" || created) throw Error("引用目标改变");
  await button("取消本条消息的作品引用").click();
  await page.goto(`${base}/audio-studio?work=first`);
  await button("Agent 协助 整篇").click();
  await input.fill("帮我润色");
  await button("发送问题").click();
  await page.waitForURL("**/?conversation=new");
  await button("夏日来信").waitFor();
  if (await page.locator(".work-reference").count()) throw Error("发送后重复引用");
  await button("关闭 夏日来信").click();
  await page.reload();
  await input.waitFor();
  if (await page.locator(".work-toolbar").count()) throw Error("已关闭的标签被重放");
  if (created !== 1 || sends.length !== 2 || sends[1].work_reference.segment) throw Error("首次发送异常");
  await page.setViewportSize({width:1360,height:850});
  await page.goto(`${base}/audio-studio`);
  await button("全部作品").waitFor();
  await screenshot("home");
  await page.emulateMedia({ colorScheme: "light" });
  await screenshot("home-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({width:390,height:844});
  await screenshot("home-mobile");
  await page.setViewportSize({width:1360,height:850});
  await button("我的作品").click();
  await screenshot("works");
  const search = page.getByRole("searchbox",{name:"搜索作品"});
  await search.fill("树荫");
  await page.locator(".sound-open").first().click();
  await button("生成整篇").waitFor();
  await screenshot("whole-script");
  if (samples.length) {
    let full;
    await page.route(`${base}/api/audio/tasks`,route=>{
      full=route.request().postDataJSON();
      const task={task_id:"whole",request:full,terminal:true,status:"completed",download_url:"/audio/tasks/test-0/content"};
      work.tasks.push(task);
      return route.fulfill({json:task});
    },{times:1});
    await button("生成整篇").click();
    await page.getByText("整篇录音",{exact:false}).first().waitFor();
    if (!full.whole_script || full.text!==Object.values(work.segments).map(row=>row.text).join("\n") ||
      await page.locator(".sound-tools button[aria-label^=试听]").count()!==3) throw Error("整篇生成改变分段");
  }
  await button("返回我的作品").click();
  await search.waitFor();
  if (await search.inputValue()!=="树荫") throw Error("返回后丢失作品搜索");
  await search.fill("");
  await button("声音库").click();
  await button("管理清晨旁白").first().waitFor();
  await screenshot("library");
  await page.setViewportSize({width:390,height:844});
  await screenshot("library-mobile");
  await button("创建声音").press("Enter");
  await focused(button("开始录音"));
  await screenshot("voice-create-mobile");
  await page.keyboard.press("Escape");
  await focused(button("创建声音"));
  await page.setViewportSize({width:1360,height:850});
  await button("创建声音").click();
  await focused(button("开始录音"));
  await screenshot("record");
  await button("换一段").click();
  await page.getByText(/清晨六点/).waitFor();
  await page.setViewportSize({width:390,height:844});
  await screenshot("clone-mobile");
  await page.setViewportSize({width:1360,height:850});
  if(samples.length){
    await page.locator(".clone-page input[type=file]").setInputFiles({name:"试音.wav",mimeType:"audio/wav",buffer:samples[0]});
    await page.locator(".clone-page .sound-peaks").waitFor();
    await page.getByRole("checkbox",{name:/拥有复刻/}).check();
    await button("重新选择").click();
  }
  await button("从已有文件选择").press("Enter");
  await page.getByRole("dialog",{name:"选择参考录音"}).waitFor();
  const recordingRow = page.getByRole("option",{name:recording.name,exact:true});
  await recordingRow.waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await screenshot("resource-picker");
  await page.keyboard.press("Escape");
  await focused(button("从已有文件选择"));
  await button("从已有文件选择").click();
  await recordingRow.locator(".resource-item-name").click();
  await page.getByRole("group",{name:recording.name}).waitFor();
  if(await page.getByRole("checkbox",{name:/拥有复刻/}).isChecked())throw Error("替换样音后仍沿用原授权");
  if(await button("复刻声音 · 3 积分").isEnabled())throw Error("未授权可提交");
  await button("返回声音库").click();
  await focused(button("创建声音"));
  await button("创建声音").click();
  await button("声音设计").click();
  await page.getByLabel("声音描述").fill("清亮的旁白");
  await button("温暖松弛").click();
  await button("声音复刻").click();
  await button("声音设计").click();
  if(await page.getByLabel("声音描述").inputValue()!=="清亮的旁白，温暖松弛")throw Error("切换后丢失声音描述");
  await button("温暖松弛").click();
  if(await page.getByLabel("声音描述").inputValue()!=="清亮的旁白")throw Error("无法移除风格");
  await screenshot("design");
  await page.keyboard.press("Escape");
  await focused(button("创建声音"));
  await button("用于作品").first().click();
  await button("龙安灵心").waitFor();
  if (page.url() !== `${base}/audio-studio`) throw Error("选用声音没有返回首页");
  const idea = "帮我写一段城市树荫的播客开场";
  await page.getByRole("textbox",{name:"文字配音"}).fill(idea);
  await screenshot("idea");
  const [ideaChat] = await Promise.all([page.waitForEvent("popup"), button("Agent 协助").click()]);
  await ideaChat.locator(".audio-intent").filter({hasText:"文字配音 · 龙安灵心"}).waitFor();
  if (await ideaChat.getByRole("textbox", { name: "发送消息" }).inputValue() !== idea) throw Error("创作意图丢失");
  await ideaChat.screenshot({path:"playwright/idea-chat.png"});
  await ideaChat.close();
  await page.goto(`${base}/audio-studio?voices=1`);
  await button("Agent 协助：龙安欢").click();
  await page.locator(".audio-intent").filter({hasText:"龙安欢"}).waitFor();
  await screenshot("voice-chat");
  await page.goto(`${base}/audio-studio?list=1`);
  await button("Agent 协助：树荫下的城市").click();
  await page.locator(".work-reference").filter({hasText:"v3"}).waitFor();
  await page.goto(`${base}/audio-studio?work=first`);
  await script.fill("这一段是新写的文稿。");
  await screenshot("dirty");
  await page.goto(`${base}/audio-studio?list=1`);
  await button("Agent 协助：树荫下的城市").click();
  await focused(button("打开草稿"));
  await page.keyboard.press("Escape");
  await focused(button("Agent 协助：树荫下的城市"));
  await page.keyboard.press("Enter");
  await focused(button("打开草稿"));
  await screenshot("draft-review");
  await button("打开草稿").click();
  await script.click();
  if (await script.inputValue() !== "这一段是新写的文稿。") throw Error("列表交接丢失草稿");
  await page.setViewportSize({width:390,height:844});
  await screenshot("dirty-mobile");
  await button("Agent 协助 第 2 段").click();
  await page.locator(".work-reference").filter({hasText:"v4"}).waitFor();
  if (created !== 1 || sends.length !== 2 || work.segments.detail.text !== "这一段是新写的文稿。") throw Error("交接未保存或提前发送");
  if (samples.length) {
    const quick = { work_id:"quick", version:1, tasks:[], segments:{} };
    const calls = [];
    let rejectEdit = true;
    await page.route(`${base}/api/audio/**`, route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const send = json => route.fulfill({json});
      if (path === "/api/audio/tasks") {
        const body = req.postDataJSON();
        calls.push(body);
        const task = { task_id:`take-${calls.length}`, request:body, work_id:"quick", terminal:true, status:"completed" };
        quick.tasks.push(task);
        if (body.operation === "generate") {
          quick.title ??= body.title;
          quick.segments["1"] ??= { ...body.parameters, text:body.text, model_id:body.model_id, version:++quick.version };
          task.terminal=false;
          task.status="queued";
        }
        if (body.operation==="save") Object.assign(task,{status:"save_failed",error:"成果保存失败"});
        return send(task);
      }
      if (path === "/api/audio/tasks/control") {
        const original = quick.tasks.find(t=>t.task_id===req.postDataJSON().task_id);
        Object.assign(original,{status:"completed",error:null});
        return send(original);
      }
      if (path === "/api/audio/works/quick") return send(quick);
      if (path === "/api/audio/script") {
        if (rejectEdit) return route.fulfill({status:409,json:{detail:"文稿保存失败"}});
        Object.assign(quick.segments["1"], req.postDataJSON().lines[0]);
        quick.version++;
        return send(quick);
      }
      return route.fallback();
    });
    const finish = i => {
      const take = quick.tasks.at(-1);
      Object.assign(take,{terminal:true,status:"completed",download_url:`/audio/tasks/test-${i}/content`});
      quick.segments["1"].candidate_id=take.task_id;
      quick.version++;
    };
    await page.evaluate(()=>localStorage.removeItem("audio-home:test"));
    await page.setViewportSize({width:1360,height:850});
    await page.goto(`${base}/audio-studio`);
    const text="晚风穿过树林，带来夏天的气息。\n今天，我们从一条小路出发。";
    await page.getByRole("textbox",{name:"文字配音"}).fill(text);
    if (await button("生成配音").isEnabled()) throw Error("未选声即可提交");
    await button("选择声音").press("Enter");
    await focused(searchVoice);
    await screenshot("quick-picker");
    await page.keyboard.press("Escape");
    await focused(button("选择声音"));
    await page.keyboard.press("Enter");
    await button("用此声音").first().click();
    await button("生成配音").focus();
    await screenshot("quick-home");
    await page.setViewportSize({width:375,height:812});
    await screenshot("quick-mobile");
    await button("龙安灵心").click();
    await button("已选用").waitFor();
    await page.waitForFunction(()=>getComputedStyle(document.querySelector(".modal > div")).transform==="none");
    await screenshot("quick-picker-mobile");
    await page.keyboard.press("Escape");
    await focused(button("龙安灵心"));
    await button("生成配音").click();
    await button("生成中…").waitFor();
    if (calls.length!==1 || calls[0].text!==text || !calls[0].replace || calls[0].parameters.voice_id!=="v0") throw Error("首次生成参数错误");
    finish(0);
    await page.reload();
    await button("播放").click();
    await button("暂停").waitFor();
    await screenshot("quick-result-mobile");
    await page.setViewportSize({width:1360,height:850});
    await screenshot("quick-result");
    const [download] = await Promise.all([page.waitForEvent("download"),page.getByRole("link",{name:"下载",exact:true}).click()]);
    let bytes=0;
    for await (const chunk of await download.createReadStream()) bytes+=chunk.length;
    if (bytes!==samples[0].length) throw Error("下载不完整");
    await button("保存为成果").click();
    await button("重试保存").click();
    await page.getByText("已保存成果").waitFor();
    if (calls[1].candidate_id!=="take-1" || calls[1].operation!=="save") throw Error("保存目标错误");
    await page.getByRole("textbox",{name:"文字配音"}).fill("新的开场。");
    await button("龙安灵心").click();
    await button("用此声音").first().click();
    await button("重新生成").click();
    await page.getByText("文稿保存失败",{exact:false}).first().waitFor();
    await screenshot("quick-failure");
    if (calls.length!==2) throw Error("保存失败仍提交生成");
    rejectEdit=false;
    await button("重新生成").click();
    await button("生成中…").waitFor();
    if (calls[2].text!=="新的开场。" || calls[2].parameters.voice_id!=="v1" || calls[2].version!==4) throw Error("未按新稿配音");
    finish(1);
    await button("生成中…").waitFor({state:"hidden"});
    await button("历史录音").click();
    await page.getByRole("dialog").getByText("旧稿",{exact:true}).waitFor();
    await screenshot("quick-history");
    if (await page.getByRole("dialog").locator("audio").count()!==2 || created!==1) throw Error("重做丢失原版或误建会话");
    const transcript = {names:{},lines:[
      {speaker:0,begin:0,end:1000,text:"今天聊聊上次的采访。"},
      {speaker:1,begin:1000,end:4000,text:"我想先从第一次见面开始说起。"},
      {speaker:0,begin:4000,end:6000,text:"那天发生了什么？"}]};
    const record = {title:"春日访谈.wav",kind:"transcription",work_id:"asr",version:2,
      segments:{transcript},tasks:[{task_id:"asr-1",source_url:"/audio/tasks/test-0/content",
        status:"completed",terminal:true,request:{segment:"transcript"}}]};
    await page.route(`${base}/api/file-uploads**`,route=>route.fulfill({json:{
      id:"upload",part_size:8388608,parts:[],sealed:false}}));
    await page.route(`${base}/api/file-uploads/**`,route=>route.fulfill({json:
      route.request().url().endsWith("/complete") ? {upload_id:"upload"} : {url:`${base}/test-part`}}));
    await page.route(`${base}/test-part`,route=>route.fulfill({body:""}));
    await page.route(`${base}/api/audio/transcription`,route=>route.fulfill({json:{model_id:"asr"}}));
    await page.route(`${base}/api/audio/tasks`,route=>{
      const body=route.request().postDataJSON();
      if(body.upload_id!=="upload" || !body.parameters.diarization_enabled) throw Error("转写输入不符");
      return route.fulfill({json:{work_id:"asr"}});
    });
    await page.route(`${base}/api/audio/works/asr`,route=>route.fulfill({json:record}));
    await page.route(`${base}/api/audio/tasks/test-0/content?inline=true`,route=>{
      const data=samples[0];
      const start=Number(route.request().headers().range?.match(/bytes=(\d+)/)?.[1] ?? 0);
      return route.fulfill({status:206,contentType:"audio/wav",body:data.subarray(start),
        headers:{"Accept-Ranges":"bytes","Content-Range":`bytes ${start}-${data.length-1}/${data.length}`}});
    });
    await page.route(`${base}/api/audio/transcription/speaker`,route=>{
      const {speaker,name}=route.request().postDataJSON();
      transcript.names[speaker]=name;
      record.version++;
      return route.fulfill({json:record});
    });
    await page.goto(`${base}/audio-studio`);
    await page.locator(".narration-mode").click();
    await page.getByRole("option",{name:"音频转文字"}).click();
    await button("从已有文件选择").focus();
    await screenshot("asr-home");
    await button("从已有文件选择").click();
    await page.getByRole("dialog").waitFor();
    const searchRecording = page.getByRole("searchbox",{name:"搜索资源"});
    await searchRecording.fill("无匹配");
    await page.getByText("没有找到内容").waitFor();
    await searchRecording.fill("访谈");
    await recordingRow.waitFor();
    await page.waitForFunction(()=>getComputedStyle(document.querySelector(".modal > div")).transform==="none");
    await screenshot("asr-picker");
    await page.keyboard.press("Escape");
    await focused(button("从已有文件选择"));
    await page.setViewportSize({width:375,height:812});
    await button("从已有文件选择").click();
    await recordingRow.waitFor();
    await screenshot("asr-picker-mobile");
    await recordingRow.locator(".resource-item-name").click();
    await page.getByText("作品将保留独立的录音副本").waitFor();
    await button("移除录音").click();
    await page.locator(".transcribe input[type=file]").setInputFiles({name:record.title,mimeType:"audio/wav",buffer:samples[0]});
    await page.getByRole("checkbox",{name:"区分说话人"}).check();
    await page.setViewportSize({width:375,height:812});
    await screenshot("asr-mobile");
    await button("开始转写").click();
    await button("00:01").click();
    await page.locator('.transcript-line[aria-current=true]').filter({hasText:"第一次见面"}).waitFor({timeout:2000});
    await screenshot("asr-reading");
    await button("说话人 1").first().click();
    const speaker = page.getByRole("textbox",{name:"说话人名称"});
    await focused(speaker);
    await speaker.fill("小满");
    await screenshot("asr-speaker");
    await speaker.press("Enter");
    await button("小满").nth(1).waitFor();
    await page.setViewportSize({width:1360,height:850});
    await screenshot("asr-result");
    const [txt] = await Promise.all([page.waitForEvent("download"),button("下载 TXT").click()]);
    let content="";
    for await(const chunk of await txt.createReadStream()) content+=chunk.toString();
    if(!content.includes("小满：那天发生了什么")) throw Error("下载遗漏说话人");
    await button("返回创作首页").click();
    await button("上传录音").waitFor();
    await page.setViewportSize({width:1360,height:850});
    await page.locator(".narration-mode").click();
    await page.getByRole("option",{name:"文字配音"}).click();
    const original="配音原稿不会被试读文字替换。";
    await page.getByRole("textbox",{name:"文字配音"}).fill(original);
    await page.locator(".narration-controls>button").first().click();
    await button("创建声音").click();
    await button("从已有文件选择").click();
    await recordingRow.locator(".resource-item-name").click();
    await page.getByRole("textbox",{name:"声音名称"}).fill("夏日旁白");
    await page.getByRole("checkbox",{name:/拥有复刻/}).check();
    await page.locator(".clone-page .sound-peaks").waitFor();
    await screenshot("clone-review");
    await page.route(`${base}/api/audio/tasks/clone-pending`,route=>{
      registered=true;
      return route.fulfill({json:{task_id:"clone-pending",request:cloneCalls[0],terminal:true,status:"completed"}});
    });
    await page.route(`${base}/api/audio/tasks`,route=>{
      const body=route.request().postDataJSON();
      cloneCalls.push(body);
      if(body.model_id!=="plus" || body.parameters.voice_id!=="clone")throw Error("声音或线路不匹配");
      if(body.capability==="voice_cloning")return route.fulfill({json:{
        task_id:"clone-pending",request:body,terminal:false,status:"queued"}});
      return route.fulfill({json:{task_id:"try",request:body,terminal:true,status:"completed",
        download_url:body.capability==="speech_synthesis"?"/audio/tasks/test-1/content":undefined}});
    });
    await button("复刻声音 · 3 积分").click();
    await button("生成试读").waitFor();
    if(cloneCalls.length!==1 || !registered)throw Error("复刻未独立提交");
    await button("生成试读").click();
    await page.locator(".clone-page .sound-peaks").nth(1).waitFor();
    await button("播放").first().click();
    await page.getByRole("group",{name:"复刻试读"}).getByRole("button",{name:"播放"}).click();
    await page.getByRole("group",{name:"原录音"}).getByRole("button",{name:"播放"}).waitFor();
    await screenshot("clone-result");
    await page.setViewportSize({width:390,height:844});
    if(await page.locator(".modal-fullscreen").evaluate(el=>el.clientWidth!==innerWidth))throw Error("试音视图未覆盖全屏");
    await screenshot("clone-result-mobile");
    await button("用这个声音配音").click();
    await button("夏日旁白").waitFor();
    if(await page.getByRole("textbox",{name:"文字配音"}).inputValue()!==original)throw Error("试读覆盖了原文稿");
    await screenshot("clone-back");
  }
  return { created, sends };
}
