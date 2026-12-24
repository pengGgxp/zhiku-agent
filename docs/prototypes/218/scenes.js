// 所有变更只在本次预览中有效。
const scenes=make('div')
scenes.className='library scenes'
scenes.hidden=true
original.append(scenes)
const workspace=go
go=n=>{scenes.hidden=true;workspace(n)}
switchTo=go
const notice=make('output')
notice.className='notice';root.append(notice)
let hideNotice
function notify(text){
  clearTimeout(hideNotice);notice.textContent=text
  hideNotice=setTimeout(()=>notice.textContent='',2600)
}
function line(...children){
  const row=make('div');row.className='line';row.append(...children);return row
}
function field(label,value){
  const wrap=make('label',label),box=make('input')
  box.value=value;wrap.append(box);return wrap
}
function scene(name,...rows){
  closeReader(false)
  if(original.inert)dismiss()
  for(const el of [...pages,home,library,resources])el.hidden=true
  side.forEach(s=>{s.classList.remove('current');s.removeAttribute('aria-current')})
  crumb.textContent=name;document.title='有谱 · '+name
  scenes.hidden=false;scenes.replaceChildren(line(make('h1',name),button('返回工作区',()=>go(+sessionStorage.getItem('218-page')||1))),...rows)
  original.scrollTop=0
  scenes.firstChild.firstChild.tabIndex=-1;scenes.firstChild.firstChild.focus()
}
let nickname='林一'
function settings(){
  const name=field('显示名称',nickname)
  const error=make('span');error.role='alert'
  openBox('个人设置',line(name,error),'保存',()=>{
    const box=name.firstElementChild
    if(!box.value.trim()){error.textContent='请填写显示名称';box.focus();return false}
    nickname=box.value.trim();side.at(-1).querySelector('span').textContent=nickname
    notify('已保存')
  })
  const close=modal.querySelector('footer button')
  function cancel(e){
    e.preventDefault()
    if(name.firstElementChild.value===nickname)return modal.close()
    if(content.querySelector('.discard'))return
    const ask=line('放弃未保存的修改？',button('继续编辑',()=>{ask.remove();name.firstElementChild.focus()}),button('放弃修改',()=>modal.close()))
    ask.classList.add('discard');content.append(ask);ask.querySelector('button').focus()
  }
  close.onclick=modal.oncancel=cancel
  function cleanup(){
    // 忽略复用弹窗时上一个场景延迟派发的关闭事件。
    if(modal.open)return
    modal.removeEventListener('close',cleanup)
    close.onclick=()=>modal.close();modal.oncancel=null
  }
  modal.addEventListener('close',cleanup)
}
const extensions=new Set()
function marketplace(){
  scene('扩展',...['文档摘要','表格分析','图片整理'].map(name=>{
    const installed=extensions.has(name)
    return line(make('strong',name),make('span',installed?'已安装':'可安装'),button(installed?'移除':'安装',()=>{
      openBox(name,make('p',installed?'移除后，新任务将无法使用此扩展。':'允许此扩展读取你在任务中选择的文件？'),installed?'确认移除':'允许并安装',()=>{
        if(installed)extensions.delete(name);else extensions.add(name)
        marketplace();notify(installed?'已移除':'已安装')
      })
    }))
  }))
}
const models=['通用模型','推理模型','图像模型','文档模型','多模态模型','向量模型','重排模型'].map(name=>({name,enabled:true}))
function admin(){
  let index=0,order=1
  const search=field('搜索模型',''),list=make('div')
  function render(){
    const found=models.filter(m=>m.name.includes(search.firstChild.nextSibling.value.trim())).sort((a,b)=>order*a.name.localeCompare(b.name,'zh'))
    list.replaceChildren(line(button('模型名称 '+(order===1?'↑':'↓'),()=>{order*=-1;render()}),make('span',`共 ${found.length} 项`)))
    if(!found.length)return list.append(line('没有匹配的模型',button('清空搜索',()=>{search.lastChild.value='';render();search.lastChild.focus()})))
    for(const m of found.slice(index,index+4)){
      list.append(line(make('strong',m.name),make('span',m.enabled?'使用中':'已停用'),button('管理',()=>{
        openBox(m.name,make('p',m.enabled?'停用后，新任务无法选择此模型。':'启用后，已授权用户可以选择此模型。'),m.enabled?'确认停用':'确认启用',()=>{m.enabled=!m.enabled;render();notify('模型状态已更新')})
      })))
    }
    const prev=button('上一页',()=>{index-=4;render()}),next=button('下一页',()=>{index+=4;render()})
    prev.disabled=!index;next.disabled=index+4>=found.length
    list.append(line(prev,`${index/4+1} / ${Math.ceil(found.length/4)}`,next))
  }
  search.oninput=()=>{index=0;render()}
  scene('模型管理',search,list);render()
}
function checkout(){
  const status=make('strong','待支付')
  function pay(){
    status.textContent='等待支付结果'
    actions.replaceChildren(button('模拟失败',()=>{status.textContent='支付未完成';actions.replaceChildren(button('重试此订单',pay))}),button('模拟成功',()=>{status.textContent='支付成功';actions.replaceChildren(button('完成',()=>go(1)))}))
  }
  const actions=line(button('确认支付',pay))
  scene('模拟收银台',line('示例订单 · 218',status),line('充值金额','¥ 10.00'),actions)
}
function login(){
  const code=field('演示验证码 · 123456',''),error=make('span');error.role='alert'
  scene('登录演示',code,error,line(button('登录',()=>{
    if(code.lastChild.value!=='123456'){error.textContent='验证码不正确，请重新输入';code.lastChild.focus();return}
    go(1);notify('已进入示例账号')
  })))
}
function hub(){
  const routes={'个人设置':settings,'扩展':marketplace,'模型管理':admin,'登录演示':login,'模拟收银台':checkout,'组件中心':()=>location.href='components.html'+location.hash,'切换外观':()=>theme.click()}
  options('体验更多场景',Object.keys(routes),key=>{if(original.inert)dismiss();routes[key]()})
}
clickable(badge,hub);badge.title=badge.ariaLabel='体验场景'
badge.innerHTML='<svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" fill="none" stroke-width="1.3"><rect x="1.5" y="1.5" width="13" height="13" rx="3"/><path d="M10 2v12"/></svg>'
pick('aside div:last-child a').onclick=e=>{e.preventDefault();hub()}
pick('aside div:last-child a').ariaLabel='体验场景与设置'
function editArt(card){
  const canvas=make('canvas'),source=card.querySelector('canvas')
  canvas.width=source.width;canvas.height=source.height;canvas.className='editor'
  canvas.ariaLabel='图片编辑画布'
  const ctx=canvas.getContext('2d',{willReadFrequently:true}),past=[],future=[]
  ctx.drawImage(source,0,0)
  const snapshot=()=>ctx.getImageData(0,0,canvas.width,canvas.height)
  function travel(from,to){
    if(!from.length)return
    to.push(snapshot());ctx.putImageData(from.pop(),0,0);refresh()
  }
  const undo=button('撤销',()=>travel(past,future)),redo=button('重做',()=>travel(future,past))
  const color=make('input');color.type='color';color.value='#ffffff';color.ariaLabel='画笔颜色'
  function refresh(){undo.disabled=!past.length;redo.disabled=!future.length}
  function remember(){past.push(snapshot());future.length=0;refresh()}
  const mirror=button('水平翻转',()=>{
    remember();ctx.save();ctx.translate(canvas.width,0);ctx.scale(-1,1);ctx.drawImage(canvas,0,0);ctx.restore()
  })
  const point=e=>[e.offsetX*canvas.width/canvas.clientWidth,e.offsetY*canvas.height/canvas.clientHeight]
  canvas.onpointerdown=e=>{
    remember();canvas.setPointerCapture(e.pointerId);ctx.beginPath();ctx.moveTo(...point(e))
    ctx.lineCap='round';ctx.lineWidth=9;ctx.strokeStyle=color.value
  }
  canvas.onpointermove=e=>{if(canvas.hasPointerCapture(e.pointerId)){ctx.lineTo(...point(e));ctx.stroke()}}
  refresh()
  const pane=make('div');pane.append(line('画笔',color,mirror,undo,redo),canvas)
  modal.close()
  openBox('编辑图片',pane,'保存副本',()=>{
    const copy=make('figure');copy.append(canvas);canvas.className=''
    canvas.onpointerdown=canvas.onpointermove=null;cards.push(copy);grid.prepend(copy)
    ready(copy,cards.length-1);tabs[0].click();notify('副本已添加到工作台')
  },true)
}
