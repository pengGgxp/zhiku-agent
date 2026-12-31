async (page, base = 'http://127.0.0.1:3320', api = 'http://127.0.0.1:8320') => {
  const {cookie} = await (await page.request.get(`${api}/__fixture/session`)).json();
  await page.context().addCookies([{name:'rag_session', value:cookie, url:api}]);

  const results=[];
  for (const [kind,label] of [['image','画面描述'],['video','视频描述']]) {
    await page.goto(base + '/'+kind+'-studio');
    const input=page.getByLabel(label,{exact:true});
    await input.fill('山峰 '+kind);
    await page.getByLabel('作品名称').fill('作品 '+kind);
    await page.getByText('保存作品',{exact:true}).click();
    await page.getByText('v1',{exact:true}).waitFor({timeout:5000});
    await page.reload();
    const option=page.getByRole('option',{name:'作品 '+kind+' · v1'});
    const id=await option.getAttribute('value',{timeout:7000});
    await page.getByLabel('打开作品').selectOption(id);
    await page.getByText('v1',{exact:true}).waitFor({timeout:5000});
    if(await input.inputValue()!=='山峰 '+kind)throw Error('未还原');
    results.push([kind,id]);
    if(kind==='image'){
      await page.getByRole('button',{name:/确认生成/}).click({timeout:6000});
      await page.locator('.studio-card .studio-star').first().waitFor({timeout:15000});
      results.push('图片候选已生成');
    }
  }

  for (const [kind, label, title, button] of [
    ['audio', '文字配音', '文字配音', 'Agent 协助'],
    ['image', '画面描述', '图片作品', 'Agent 协作'],
    ['video', '视频描述', '视频作品', 'Agent 协作'],
  ]) {
    await page.goto(`${base}/${kind}-studio`);
    await page.getByLabel(label,{exact:true}).fill('原稿');
    const [chat] = await Promise.all([page.waitForEvent('popup'),page.getByRole('button',{name:button}).click()]);
    const input=chat.getByLabel('发送消息',{exact:true}).first();
    await input.waitFor({timeout:30000});
    await input.fill('建议测试'); await input.press('Enter');
    await chat.getByText(`带回${title}`,{exact:true}).first().click({timeout:16000});
    await page.getByText('采用建议').waitFor({timeout:5000});
    const text=page.getByLabel(label,{exact:true});
    if(await text.inputValue()!=='原稿')throw Error('原稿被覆盖');
    await page.getByText('采用建议').click();
    const answer=await text.inputValue();
    if(answer!=='云海上的山峰')throw Error(answer);
    await chat.close(); results.push(kind + " 草稿已采用");
  }

  await page.goto(base + '/image-studio');
  const text=page.getByLabel('画面描述',{exact:true});
  await text.fill('草稿'); await page.getByText('保存作品',{exact:true}).click();
  await page.getByText('v1',{exact:true}).waitFor({timeout:4000});
  const [chat]=await Promise.all([page.waitForEvent('popup'),page.getByRole('button',{name:'Agent 协作'}).click()]);
  const input=chat.getByLabel('发送消息',{exact:true}).first();
  await input.fill('作品测试'); await input.press('Enter');
  await chat.getByText('打开图片作品',{exact:true}).first().click({timeout:9000});
  await chat.locator('.work-editor').getByText('v2',{exact:true}).waitFor({timeout:7000});
  const a=await text.inputValue(),b=await chat.locator('.work-editor').getByLabel('画面描述',{exact:true}).inputValue();
  if (a !== '已更新的山峰' || b !== a) throw Error('作品未同步');
  const active = chat.locator('.work-body:not([hidden])').getByLabel('画面描述', { exact: true });
  await active.fill('本地修改');
  await chat.getByRole('button', { name: '新建标签' }).click();
  await chat.locator('.work-tabs > div').first().locator('button').first().click();
  if (await active.inputValue() !== '本地修改') throw Error('切换丢失修改');
  await chat.close();
  return [...results, '作品协作与标签切换通过'];
}
