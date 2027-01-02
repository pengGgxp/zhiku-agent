async (page, base = 'http://127.0.0.1:3320', api = 'http://127.0.0.1:8320') => {
  const {cookie} = await (await page.request.get(`${api}/__fixture/session`)).json();
  await page.context().addCookies([{name:'rag_session', value:cookie, url:api}]);
  const results=[];
  const button = (name, scope=page) => scope.getByRole('button',{name,exact:true}).first();
  for (const [kind,label] of [['image','画面描述'],['video','视频描述']]) {
    await page.goto(`${base}/${kind}-studio`);
    const input=page.getByLabel(label,{exact:true});
    const title=`山峰 ${kind} ${Date.now()}`;
    await input.fill(title);
    await page.getByText('草稿已保存',{exact:true}).waitFor({timeout:6000});
    await page.reload();
    await page.getByText('草稿已保存',{exact:true}).waitFor({timeout:6000});
    if(await input.inputValue()!==title)throw Error('未还原');
    await button('我的作品').click();
    await page.getByLabel('搜索作品').fill(title);
    await button(title).click();
    await input.waitFor();
    if(await input.inputValue()!==title)throw Error('作品串稿');
    results.push(kind+' 自动保存和搜索重开');
    if(kind==='image'){
      await page.locator('.studio-submit').click({timeout:7000});
      await page.locator('.studio-card .studio-star').first().waitFor({timeout:15000});
      await button('导出').click();
      await page.getByText(/已导出到 images/).waitFor({timeout:6000});
      await button('Agent 协助').click();
      const chat=page.getByLabel('发送消息',{exact:true}).first();
      await page.locator('.work-editor .studio-star').waitFor({timeout:16000});
      await chat.fill('作品测试'); await chat.press('Enter');
      await page.waitForFunction(() => document.querySelector('.work-editor textarea[aria-label="画面描述"]')?.value==='已更新的山峰',null,{timeout:15000});
      results.push('图片候选、交付和已保存作品协作');
    }
  }
  for (const [kind,label] of [['audio','文字配音'],['image','画面描述'],['video','视频描述']]) {
    await page.goto(`${base}/${kind}-studio`);
    const text=page.getByLabel(label,{exact:true});
    await text.fill('原稿');
    const chat=kind==='audio' ? (await Promise.all([page.waitForEvent('popup'),button('Agent 协助').click()]))[0] : page;
    if (kind!=='audio') {
      await button('Agent 协助').click();
      await page.locator('.work-editor').getByText('草稿已保存',{exact:true}).waitFor({timeout:10000});
    }
    const input=chat.getByLabel('发送消息',{exact:true}).first();
    await input.fill('建议测试'); await input.press('Enter');
    await page.getByText('建议测试',{exact:true}).waitFor({timeout:16000});
    if(await button('带回图片作品',chat).count() || await button('采用建议',chat).count()) throw Error('讨论结果仍要求二次带回');
    if (kind==='audio') await chat.close();
    results.push(kind+' 讨论结果直接留在当前线程');
  }
  return results;
}
