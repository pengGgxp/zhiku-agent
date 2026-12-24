// 本地交互样稿，不访问业务接口。
const all=s=>[...document.querySelectorAll(s)]
const sidebar=pick('aside'), small=matchMedia('(max-width:760px)'), root=document.body
const modal=pick('dialog'), content=pick('#body')
function make(tag,text=''){const el=document.createElement(tag);el.textContent=text;return el}
function button(text,fn){const el=make('button',text);el.type='button';el.onclick=fn;return el}
function clickable(el,fn){
  el.tabIndex=0;el.setAttribute('role','button');el.onclick=fn
  el.onkeydown=e=>{if(e.target===el&&['Enter',' '].includes(e.key)){e.preventDefault();el.click()}}
}
function openBox(title,body,action,fn,wide=false){
  pick('dialog h2').textContent=title
  content.replaceChildren(body)
  modal.classList.toggle('wide',wide)
  const bar=pick('dialog footer')
  bar.replaceChildren(bar.firstElementChild)
  if(action){const submit=make('button',action);submit.type='submit';bar.append(submit)}
  modal.querySelector('form').onsubmit=e=>{e.preventDefault();if(fn&&fn()!==false)modal.close()}
  modal.showModal()
  modal.querySelector('input,textarea,button')?.focus()
}
function options(title,items,choose){
  const list=make('div');list.className='choices'
  items.forEach((item,i)=>list.append(button(item,()=>{modal.close();choose(item,i)})))
  list.onkeydown=e=>{
    if(!['ArrowDown','ArrowUp'].includes(e.key))return
    e.preventDefault()
    const index=[...list.children].indexOf(e.target)
    list.children[(index+(e.key==='ArrowDown'?1:-1)+items.length)%items.length].focus()
  }
  openBox(title,list)
}
const shade=make('div');shade.className='shade';root.append(shade)
const toggle=pick('aside a'),menu=button('',()=>draw(true))
menu.innerHTML=svg('panel-left');menu.className='menu';menu.ariaLabel='打开导航'
header.prepend(menu)
const crumb=header.childNodes[3],badge=make('span','交互样稿');badge.className='badge';header.lastElementChild.before(badge)
const theme=header.lastElementChild
theme.ariaLabel='切换外观'
toggle.setAttribute('role','button')
toggle.onkeydown=e=>{if(e.key===' '){e.preventDefault();toggle.click()}}
theme.onclick=e=>{e.preventDefault();location.hash=location.hash?'':'dark';localStorage.setItem('218-theme',location.hash)}
if(!location.hash&&localStorage.getItem('218-theme'))location.hash='dark'
let slim=localStorage.getItem('218-slim')==='yes'
function draw(open=false){
  const drawer=small.matches&&open, folded=!small.matches&&slim
  root.classList.toggle('drawer',drawer);root.classList.toggle('slim',folded)
  original.inert=drawer;sidebar.inert=small.matches&&!drawer
  toggle.title=toggle.ariaLabel=small.matches?'关闭导航':folded?'展开侧栏':'折叠侧栏'
  toggle.setAttribute('aria-expanded',String(!folded&&(!small.matches||drawer)))
  menu.setAttribute('aria-expanded',String(drawer))
  if(drawer)requestAnimationFrame(()=>{if(original.inert)toggle.focus()})
}
function dismiss(){draw();menu.focus()}
toggle.onclick=e=>{e.preventDefault();if(small.matches)return dismiss();slim=!slim;localStorage.setItem('218-slim',slim?'yes':'no');draw()}
shade.onclick=dismiss
small.onchange=()=>draw()
document.addEventListener('keydown',e=>{
  if(modal.open||(!reader.hidden&&small.matches))return
  if(e.key==='Escape'&&root.classList.contains('drawer'))dismiss()
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='b'){e.preventDefault();if(small.matches&&!original.inert)menu.click();else toggle.click()}
})
side.forEach((el,i)=>{
  el.title=el.ariaLabel=el.textContent.trim()
  for(const n of [...el.childNodes])if(n.nodeType===3)n.replaceWith(make('span',n.textContent))
  if(i>0&&i<5)clickable(el,()=>{go(i);if(i===1)input.focus()})
})
side[1].onclick=()=>openChat(null)
side[2].before(make('small','工作空间'))
draw()
const resources=make('div');resources.className='library';original.append(resources)
function go(n){
  closeReader(false)
  if(original.inert)dismiss()
  pages.forEach(p=>p.hidden=n!==4)
  home.hidden=n!==1;library.hidden=n!==2;resources.hidden=n!==3
  side.forEach((s,i)=>{s.classList.toggle('current',i===n);s.setAttribute('aria-current',i===n?'page':'false')})
  crumb.textContent=n===1&&current?current.textContent:side[n].title
  document.title='有谱 · '+crumb.textContent
  original.scrollTop=0;sessionStorage.setItem('218-page',n)
}
switchTo=go
pick('aside div:last-child a').onclick=e=>{
  e.preventDefault();options('外观',['浅色','深色'],(_,i)=>{if(!!location.hash!==!!i)theme.click()})
}
pick('aside div:last-child a').ariaLabel='外观设置'
clickable(side.at(-1).querySelector('i'),()=>pick('aside div:last-child a').click())
const input=pick('.home textarea'),thread=make('div')
thread.className='thread';thread.setAttribute('aria-live','polite');home.prepend(thread)
const [attach,libButton,tools,modelButton,send]=all('.home footer button')
const defaultLibrary=libButton.innerHTML
const files=['品牌视觉规范.pdf','访谈整理.docx','发布会提纲.md']
library.querySelectorAll('.entry:not(.head)')[2].dataset.file=files[2]
const excerpts=[
  ['第 4 页','品牌色与版式','将主色留给最重要的操作。标题、正文与注释用字号和字重区分，避免用多种颜色同时强调。','在海报、网页和移动端使用同一套字阶，发布前逐一核对。'],
  ['第 2 节','挑选方案','受访者通常会先标记两到三张候选图，再把它们并排比较。','比较时最常看的细节是主体轮廓、文字留白和光线。'],
  ['第 3 节','新品亮相','开场先展示完整海报，再依次介绍产品细节和使用场景。','现场屏幕使用横版画面，右侧预留标题位置。']
]
const reader=make('section')
reader.className='reader';reader.hidden=true;reader.ariaLabel='资料原文'
root.append(reader)
let returnTo
function closeReader(restore=true){
  if(reader.hidden)return
  reader.hidden=true;draw()
  if(restore)returnTo?.focus({preventScroll:true})
}
function readFile(name,from){
  returnTo=from
  const [place,title,quote,note]=excerpts[files.indexOf(name)]
  const close=button('×',()=>closeReader());close.ariaLabel='关闭原文'
  const head=make('div');head.append(make('strong',name),close)
  const use=button('添加到对话',()=>{go(1);attach.textContent=name;input.focus()})
  reader.replaceChildren(head,make('small','示例资料 · '+place),make('h2',title),make('blockquote',quote),make('p',note),use)
  reader.hidden=false;original.inert=small.matches
  close.focus({preventScroll:true})
}
small.addEventListener('change',()=>{if(!reader.hidden)original.inert=small.matches})
document.addEventListener('keydown',e=>{
  if(!reader.hidden&&!modal.open&&e.key==='Escape'&&!picker.matches(':popover-open'))closeReader()
})
resources.append(make('h1','我的资源'))
files.forEach((name,i)=>{
  const item=button('',()=>readFile(name,item))
  item.append(make('strong',name),make('span',excerpts[i][1]),make('small','↗'))
  item.className='file-row';resources.append(item)
})
// 快捷选项使用非模态浮层；浏览器负责外部点击与 Esc。
const picker=make('div')
picker.id='quick-picker';picker.popover='auto';picker.role='listbox'
root.append(picker)
let trigger
function positionPicker(){
  if(!picker.matches(':popover-open'))return
  const rect=trigger.getBoundingClientRect()
  const toolbar=trigger.closest('footer').getBoundingClientRect()
  const above=toolbar.top-16,below=innerHeight-toolbar.bottom-16
  const up=below<picker.scrollHeight && above>below
  picker.style.maxHeight=Math.min(360,up?above:below)+'px'
  picker.style.left=Math.max(10,Math.min(rect.left,innerWidth-picker.offsetWidth-10))+'px'
  picker.style.top=(up?toolbar.top-picker.offsetHeight-6:toolbar.bottom+6)+'px'
}
window.addEventListener('resize',positionPicker)
original.addEventListener('scroll',positionPicker)
picker.onbeforetoggle=e=>{
  if(e.newState==='closed')trigger.setAttribute('aria-expanded','false')
}
picker.onkeydown=e=>{
  if(e.key==='Tab'){picker.hidePopover();trigger.focus({preventScroll:true});return}
  const list=[...picker.children],index=list.indexOf(document.activeElement)
  const next={ArrowDown:(index+1)%list.length,ArrowUp:(index+list.length-1)%list.length,Home:0,End:list.length-1}[e.key]
  if(next!==undefined){e.preventDefault();list[next].focus()}
}
function selectFor(el,title,values,onChoose){
  el.setAttribute('aria-haspopup','listbox')
  el.setAttribute('aria-controls',picker.id)
  el.setAttribute('aria-expanded','false')
  el.popoverTargetElement=picker
  el.onclick=e=>{
    e.preventDefault()
    if(picker.matches(':popover-open')){
      picker.hidePopover()
      if(trigger===el)return
    }
    trigger=el
    const items=typeof values==='function'?values():values
    picker.ariaLabel=title
    picker.replaceChildren(...items.map((value,i)=>{
      const option=button(value,()=>{
        picker.hidePopover()
        if(onChoose)onChoose(value,i)
        else el.replaceChildren(value)
        if(!el.querySelector('svg'))el.insertAdjacentHTML('beforeend',svg('chevron-down'))
        el.closest('article').querySelector('textarea').focus({preventScroll:true})
      })
      option.role='option';option.tabIndex=-1
      option.ariaSelected=String(value===el.textContent.trim())
      return option
    }))
    el.setAttribute('aria-expanded','true')
    picker.showPopover({source:el});positionPicker()
    const selected=picker.querySelector('[aria-selected=true]')||picker.firstChild
    selected.focus({preventScroll:true})
    picker.scrollTop=selected.offsetTop-picker.clientHeight/2
  }
  el.onkeydown=e=>{if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();el.click()}}
}
attach.ariaLabel='添加附件'
selectFor(attach,'添加附件',[...files,'移除附件'],(v,i)=>{if(i===files.length)attach.innerHTML=svg('plus');else attach.textContent=v})
selectFor(modelButton,'选择对话模型',['通用模型','推理模型'])
selectFor(libButton,'选择知识库',()=>[...all('.library .entry:not(.head)').filter(row=>row.querySelector('b')?.textContent==='可检索').map(row=>row.firstElementChild.textContent),'不使用知识库'])
selectFor(tools,'选择工具',['联网搜索','资料检索','关闭工具'])
let responseTimer
function finish(){clearInterval(responseTimer);responseTimer=null;send.innerHTML=svg('arrow-up');send.ariaLabel='发送'}
send.onclick=()=>{
  if(responseTimer){
    finish()
    const answer=thread.lastElementChild, question=answer.previousSibling.textContent
    answer.append(button('已停止 · 重新生成',()=>{
      if(responseTimer)return
      const draft=input.value
      input.value=question;send.click();input.value=draft
    }))
    return
  }
  if(!input.value.trim()){input.focus();return}
  const answer=make('p'),question=input.value.trim()
  thread.append(make('p',question),answer);input.value=''
  send.textContent='停止';send.ariaLabel='停止'
  let i=0
  const libraryRow=all('.library .entry:not(.head)').find(row=>row.firstElementChild.textContent===libButton.textContent)
  const source=libraryRow?.dataset.file||files.find(name=>attach.textContent===name)||(libraryRow?files[0]:null)
  const copy=source?'示例回答：'+excerpts[files.indexOf(source)][2]:'示例回答：建议先确定品牌主色和字体，再把它们应用到同一组页面上检查阅读体验。'
  responseTimer=setInterval(()=>{
    answer.textContent=copy.slice(0,++i)
    if(i>=copy.length){
      finish()
      if(source){
        const cite=button('来源 · '+source,()=>readFile(source,cite))
        answer.append(cite)
      }
    }
  },65)
}
input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();if(!responseTimer)send.click()}}
const recent=all('aside p')
const sessions=new Map()
let current=null
function openChat(key){
  if(key!==current||!key){
    if(responseTimer)send.click()
    if(!current&&(input.value||thread.children.length)){
      current=make('p',(thread.firstChild?.textContent||input.value).slice(0,24))
      const saved=current
      saved.dataset.age='刚刚'
      clickable(saved,()=>openChat(saved));pick('#filter').after(saved)
    }
    if(current)sessions.set(current,{nodes:[...thread.children],draft:input.value,file:attach.innerHTML,lib:libButton.innerHTML})
    const saved=sessions.get(key)
    thread.replaceChildren(...(saved?.nodes||[]));current=key
    if(key&&!saved)thread.append(make('p',key.textContent),make('p','上次讨论：保留原有构图，比较不同配色。'))
    input.value=saved?.draft||'';attach.innerHTML=saved?.file||svg('plus');libButton.innerHTML=saved?.lib||defaultLibrary
  }
  for(const p of all('aside p'))p.classList.toggle('active',p===key)
  recentSearch.hidden=true;recentSearch.value='';recentSearch.oninput()
  go(1);input.focus()
}
recent.forEach(p=>clickable(p,()=>openChat(p)))
const recentSearch=pick('#filter')
recentSearch.oninput=()=>{
  const rows=all('aside p')
  for(const row of rows)row.hidden=!row.textContent.includes(recentSearch.value.trim())
  pick('#no-chat').hidden=rows.some(row=>!row.hidden)
}
pick('#find').onclick=()=>{
  recentSearch.hidden=!recentSearch.hidden
  recentSearch.value='';recentSearch.oninput()
  if(!recentSearch.hidden)recentSearch.focus()
}
recentSearch.onkeydown=e=>{
  if(e.key==='Escape'){e.stopPropagation();pick('#find').click();pick('#find').focus()}
  if(e.key==='Enter')pick('aside p:not([hidden])')?.click()
}
all('.suggest button').forEach((el,i)=>el.onclick=()=>{
  if(i===2)return go(4)
  if(i)libButton.textContent=names[2]
  else attach.textContent=files[0]
  input.value=i?'发布会开场有哪些安排？':'请从文档中提炼品牌设计要点。'
  input.focus()
})
const search=pick('.search input'),empty=make('div','没有匹配的知识库')
empty.className='empty';library.append(empty)
function filter(){
  const list=[...library.querySelectorAll('.entry:not(.head)')]
  list.forEach(el=>el.hidden=!el.firstElementChild.textContent.includes(search.value.trim()))
  empty.hidden=list.some(el=>!el.hidden)
}
function clear(){search.value='';filter();reset.hidden=true;search.focus()}
empty.append(button('清空搜索',clear));search.oninput=filter;search.onkeydown=e=>{if(e.key==='Escape')clear()};filter()
function wire(row){
  clickable(row,()=>{
    const name=row.firstElementChild.textContent
    const state=row.children[2]
    if(state.textContent==='待添加'){
      options('从我的资源添加文档',files,file=>{
        row.children[1].textContent='1 份'
        state.textContent='处理中';state.className='wait'
        row.dataset.file=file
        setTimeout(()=>{state.textContent='可检索';state.className=''},2200)
      })
      return
    }
    const pending=state.textContent==='处理中'
    openBox(name,make('p',pending?'文档正在处理，完成后可用于问答。':row.dataset.file||'可将这个知识库作为本次对话的资料来源。'),
      pending?null:'开始问答',()=>{go(1);libButton.textContent=name;requestAnimationFrame(()=>input.focus())})
  })
}
library.querySelectorAll('.entry:not(.head)').forEach(wire)
pick('.library section button').onclick=()=>{
  const field=make('input');field.placeholder=field.ariaLabel='知识库名称';field.required=true
  field.oninput=()=>field.setCustomValidity('')
  openBox('新建知识库',field,'创建',()=>{
    const name=field.value.trim()
    if(!name||names.includes(name)){field.setCustomValidity(name?'名称已存在':'请填写名称');field.reportValidity();return false}
    names.unshift(name)
    const row=pick('.library .entry:not(.head)').cloneNode(true)
    row.firstElementChild.lastChild.textContent=name;row.children[1].textContent='0 份';row.children[2].textContent='待添加';row.children[3].textContent='刚刚'
    row.children[2].className='wait'
    wire(row);pick('.head').after(row);clear();requestAnimationFrame(()=>row.focus())
  })
}
go(Number(sessionStorage.getItem('218-page'))||1)

// 任务卡保留位置；本地演示只复用预绘制的素材。
const grid=pick('.grid'),cards=all('figure'),images=all('figure canvas')
const bar=pick('main>section'),compare=bar.lastElementChild
const clearStars=button('取消选择',()=>{
  for(const card of selected()){
    card.dataset.star='false'
    card.querySelector('b').setAttribute('aria-pressed','false')
  }
  view=0;sync();tabs[0].focus()
})
compare.before(clearStars)
const tabs=['全部','进行中','已选'].map((name,i)=>{
  const tab=button(name,()=>{view=i;sync()})
  bar.children[i+1].replaceWith(tab)
  return tab
})
let view=0
const selected=()=>cards.filter(card=>card.dataset.star==='true')
function sync(){
  const active=cards.filter(card=>card.dataset.state==='running')
  const sets=[cards,active,selected()]
  tabs.forEach((tab,i)=>{
    tab.textContent=['全部','进行中','已选'][i]+' '+sets[i].length
    tab.setAttribute('aria-pressed',i===view)
  })
  compare.disabled=sets[2].length<2
  clearStars.hidden=!sets[2].length
  side[4].dataset.running=active.length||''
  compare.lastChild.textContent='并排比较 · '+sets[2].length
  cards.forEach(card=>card.hidden=!sets[view].includes(card))
  gridEmpty.hidden=!!sets[view].length
}
const gridEmpty=make('div','暂无符合条件的图片')
gridEmpty.className='empty';gridEmpty.append(button('查看全部',()=>tabs[0].click()))
grid.append(gridEmpty)
const writing=pick('main>article>div'),description=make('textarea')
description.value=writing.firstChild.textContent;description.ariaLabel='画面描述'
writing.firstChild.replaceWith(description)
function gallery(group,choosing=false){
  const pair=make('div')
  if(group.length>1)pair.className='pair'
  group.forEach(card=>{
    const img=make('img');img.src=card.querySelector('canvas').toDataURL();img.alt='作品 '+(cards.indexOf(card)+1)
    const item=make('div');item.append(img,button('用作参考图',()=>{
      writing.querySelector('img')?.remove();img.width=60;writing.prepend(img)
      clickable(img,()=>img.remove());img.title='移除参考图';modal.close();description.focus()
    }))
    const save=make('a','保存图片')
    save.href=img.src;save.download=img.alt+'.png'
    item.append(button('编辑图片',()=>editArt(card)),save);pair.append(item)
  })
  openBox(choosing?'选择参考图':group.length>1?'并排比较':'查看图片',pair,null,null,true)
}
compare.onclick=()=>gallery(selected())
function ready(card,index){
  card.dataset.state='done'
  const art=card.querySelector('canvas')||make('canvas')
  if(!art.width||!card.contains(art)){
    art.width=768;art.height=600;art.getContext('2d').drawImage(images[index%images.length],0,0)
  }
  const star=make('b');star.innerHTML=svg('star');star.ariaLabel='候选 '+(index+1)
  card.dataset.star=String(!!card.querySelector('b'))
  star.setAttribute('aria-pressed',card.dataset.star)
  clickable(star,e=>{
    e.stopPropagation();card.dataset.star=String(card.dataset.star!=='true')
    star.setAttribute('aria-pressed',card.dataset.star);sync()
  })
  clickable(art,()=>gallery([card]));art.ariaLabel='查看图片 '+(index+1)
  card.replaceChildren(art,star,make('label',String(index+1).padStart(2,'0')))
}
function running(card,fail=false){
  const end=reason=>{
    clearTimeout(timer);card.dataset.state='failed'
    card.replaceChildren(make('span',reason),button('重试',()=>{running(card);sync()}));sync()
  }
  card.dataset.state='running'
  card.replaceChildren(make('em'),make('span','正在生成'),button('停止',()=>end('已停止')))
  const timer=setTimeout(()=>{if(fail)return end('生成失败');ready(card,cards.indexOf(card));sync()},fail?12000:3500)
}
cards.slice(0,-1).forEach(ready);running(cards.at(-1),true);sync()
const [add,engine,ratio,count,spec,submit]=all('main>article footer button')
add.ariaLabel='添加参考图'
add.onclick=()=>gallery(cards.filter(card=>card.dataset.state==='done'),true)
selectFor(engine,'生成模型',['GPT Image','Gemini Image'])
selectFor(ratio,'画面比例',['4:3','16:9','1:1'])
selectFor(spec,'质量',['标准','高质量'])
let qty=4
selectFor(count,'任务数量',Array.from({length:8},(_,i)=>`${i+1} 个任务`),(name,i)=>{
  qty=i+1;count.textContent=name
})
submit.onclick=()=>{
  if(!description.value.trim())return description.focus()
  const batch=document.createDocumentFragment()
  for(let i=0;i<qty;i++){const card=make('figure');card.dataset.prompt=description.value.trim();cards.push(card);batch.append(card);running(card)}
  grid.prepend(batch)
  pick('main>nav').firstChild.textContent=description.value.trim()
  pick('main>nav time').textContent=`最近提交 · ${qty} 个任务`
  tabs[0].click();grid.scrollIntoView({block:'center'})
}
writing.querySelectorAll('span').forEach((el,i)=>clickable(el,()=>{
  const draft=make('textarea');draft.rows=5;draft.value=(i?description.value:'山脊上的巨型行星')+'，低角度广角构图，蓝调暮色，细腻胶片质感。'
  openBox('提示词预览',draft,'采用提示词',()=>{description.value=draft.value})
}))
pick('main>nav svg').remove()
pick('main>nav time').textContent='示例作品'
submit.textContent='确认生成'
const tip=make('div')
tip.className='tip';tip.hidden=true;root.append(tip)
for(const el of side.slice(1,5)){
  const show=()=>{
    if(!root.classList.contains('slim'))return
    tip.textContent=el.ariaLabel;tip.style.top=el.getBoundingClientRect().top+5+'px';tip.hidden=false
  }
  const hide=()=>tip.hidden=true
  el.onmouseenter=el.onfocus=show
  el.onmouseleave=el.onblur=hide
  el.addEventListener('click',hide)
}
document.addEventListener('keydown',e=>{if(e.key==='Escape')tip.hidden=true})
const reset=button('×',clear)
reset.ariaLabel='清空关键词';search.after(reset)
reset.hidden=true
search.oninput=()=>{filter();reset.hidden=!search.value}
