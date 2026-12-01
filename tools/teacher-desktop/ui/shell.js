'use strict';
const help = document.getElementById('help');
const updates = document.getElementById('updates');
let latestState;
let tabPointer=null,suppressTabClickUntil=0;
window.addEventListener('keydown',event=>{if(event.key==='Escape'&&tabPointer)tabPointer.cancelled=true;},true);
async function showUpdates() { if (help.open) help.close(); await window.teacherApp.action('help-open'); if (!updates.open) updates.showModal(); }
updates.addEventListener('close', () => { if (!help.open) window.teacherApp.action('help-close'); });
window.teacherApp.onUpdates(showUpdates);
async function showHelp() { if (updates.open) updates.close(); await window.teacherApp.action('help-open'); if (!help.open) help.showModal(); }
help.addEventListener('close', () => { if (!updates.open) window.teacherApp.action('help-close'); });
window.teacherApp.onHelp(showHelp);
document.getElementById('brand').addEventListener('click', event => { event.preventDefault(); window.teacherApp.action('cabinet'); });
const tabList = document.getElementById('platform-tabs');
function revealActiveTab() {
  tabList.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
window.addEventListener('resize', revealActiveTab);
document.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', async () => {
  if (button.dataset.action === 'help') { await showHelp(); return; }
  if (button.dataset.action === 'updates') { await showUpdates(); return; }
  if (button.dataset.action === 'recording-settings') help.close();
  button.disabled = true;
  const action = button.dataset.action;
  const anchor = action === 'tools-menu' ? button.getBoundingClientRect().left : undefined;
  try { await window.teacherApp.action(action, anchor); } finally { button.disabled = false; if (latestState) render(latestState); }
}));
function renderTabs(state) {
  if(tabPointer)return;
  const list=tabList;
  const focusedId=document.activeElement?.closest?.('[role="tab"]')?.dataset.tabId;
  list.replaceChildren();
  for(const tab of state.tabs||[]) {
    const item=document.createElement('div');item.className='platform-tab';item.role='tab';item.dataset.tabId=tab.id;
    item.setAttribute('aria-selected',String(tab.id===state.activeTabId));item.tabIndex=tab.id===state.activeTabId?0:-1;item.title=tab.title;
    const label=document.createElement('span');label.className='platform-tab__title';label.textContent=tab.title;item.append(label);
    if(tab.audible){const audio=document.createElement('span');audio.className='platform-tab__audio';audio.textContent='♫';audio.title='Вкладка воспроизводит звук';item.append(audio);}
    if(state.tabs.length>1){const close=document.createElement('button');close.className='platform-tab__close';close.textContent='×';close.title='Закрыть вкладку';close.setAttribute('aria-label','Закрыть вкладку «'+tab.title+'»');close.addEventListener('click',event=>{event.stopPropagation();void window.teacherApp.action('tab-close',tab.id);});item.append(close);}
    item.addEventListener('click',()=>{if(Date.now()>=suppressTabClickUntil)void window.teacherApp.action('tab-select',tab.id);});
    item.addEventListener('pointerdown',event=>{if(event.button!==0||event.target.closest('button'))return;tabPointer={id:tab.id,pointerId:event.pointerId,x:event.clientX,y:event.clientY,dragging:false,cancelled:false};item.setPointerCapture(event.pointerId);});
    item.addEventListener('pointermove',event=>{if(tabPointer?.pointerId!==event.pointerId)return;if(!tabPointer.dragging&&Math.hypot(event.clientX-tabPointer.x,event.clientY-tabPointer.y)>8){tabPointer.dragging=true;item.setPointerCapture(event.pointerId);}if(tabPointer.dragging)event.preventDefault();});
    const finishDrag=(event,cancelled=false)=>{if(tabPointer?.pointerId!==event.pointerId)return;const drag=tabPointer;tabPointer=null;if(item.hasPointerCapture(event.pointerId))item.releasePointerCapture(event.pointerId);if(drag.dragging){suppressTabClickUntil=Date.now()+250;if(!cancelled&&!drag.cancelled)void window.teacherApp.action('tab-detach-drag',drag.id);if(latestState)renderTabs(latestState);}};
    item.addEventListener('pointerup',event=>finishDrag(event));item.addEventListener('pointercancel',event=>finishDrag(event,true));
    item.addEventListener('contextmenu',event=>{event.preventDefault();void window.teacherApp.action('tab-menu',tab.id);});
    item.addEventListener('auxclick',event=>{if(event.button===1){event.preventDefault();void window.teacherApp.action('tab-close',tab.id);}});
    item.addEventListener('keydown',event=>{if(['Enter',' '].includes(event.key)){event.preventDefault();void window.teacherApp.action('tab-select',tab.id);}if(event.key==='ArrowRight'||event.key==='ArrowLeft'){event.preventDefault();void window.teacherApp.action(event.key==='ArrowRight'?'tab-next':'tab-previous');}});
    list.append(item);
  }
  if(focusedId)list.querySelector('[data-tab-id="'+CSS.escape(state.activeTabId)+'"]')?.focus();
  revealActiveTab();
  document.getElementById('tab-reload').classList.toggle('is-loading',state.page==='loading');
  document.querySelector('[data-action="tab-new"]').disabled=(state.tabs?.length||0)>=12;
}
function render(state) {
  latestState = state;
  renderTabs(state);
  document.getElementById('version').textContent = `Версия ${state.version}`;
  document.getElementById('recorder-dot').classList.toggle('ready', state.recorderReady);
  document.getElementById('overlay').hidden = state.page === 'ready';
  document.getElementById('heading').textContent = state.page === 'error' ? 'Не удалось открыть кабинет' : 'Открываем ваш кабинет';
  document.getElementById('message').textContent = state.page === 'error' ? 'Проверьте подключение к интернету и попробуйте снова. Пульт и записи на компьютере доступны отдельно.' : 'Расписание, ученики и уроки — в одном окне.';
  document.getElementById('loading').hidden = state.page === 'error';
  document.getElementById('error-actions').hidden = state.page !== 'error';
  const update = state.update || { status: 'idle' };
  const messages = {
    idle: ['Автоматическое обновление включено', 'Новые версии проверяются при запуске и каждые 6 часов.'],
    checking: ['Проверяем новую версию', 'Можно продолжать работать в кабинете.'],
    current: ['У вас последняя версия', 'Приложение проверит обновления позже.'],
    available: ['Есть новая версия', 'Готовим загрузку обновления.'],
    waiting: ['Загрузим после урока', 'Пульт занят или в приложении воспроизводится звук. Обновление подождёт.'],
    downloading: ['Скачиваем обновление', `${update.percent || 0}% · Приложение продолжает работать.`],
    ready: ['Обновление готово', update.waitingToInstall ? 'Завершите запись, загрузку или воспроизведение звука, затем нажмите «Обновить».' : `Версия ${update.version} установится при закрытии приложения или по кнопке «Обновить».`],
    installing: ['Устанавливаем обновление', 'Приложение закроется и откроется снова после установки.'],
    error: ['Сейчас не удалось обновиться', 'Рабочая версия сохранена. Проверьте интернет — приложение попробует позже.'],
    development: ['Режим разработки', 'Автоматические обновления работают в установленном приложении.']
  };
  const [title, message] = messages[update.status] || messages.idle;
  document.getElementById('update-title').textContent = title;
  document.getElementById('update-message').textContent = message;
  document.getElementById('update-version').textContent = `Установлена версия ${state.version}`;
  const toolbarIndicator = document.getElementById('toolbar-indicator');
  toolbarIndicator.hidden = update.status !== 'ready' && !state.download;
  toolbarIndicator.parentElement.title = state.download || (update.status === 'ready' ? title : 'Загрузки, входы, обновления и справка');
  document.getElementById('update-progress').hidden = update.status !== 'downloading';
  document.getElementById('update-progress').value = update.percent || 0;
  document.getElementById('check-updates').disabled = ['checking', 'downloading', 'ready', 'development'].includes(update.status);
  document.getElementById('update-install').hidden = update.status !== 'ready';
  const notice = document.getElementById('update-notice');
  notice.hidden = !['available', 'waiting', 'downloading', 'ready', 'installing'].includes(update.status) && !(update.status === 'error' && update.version);
  document.body.classList.toggle('has-update-notice', !notice.hidden);
  document.getElementById('notice-title').textContent = update.status === 'ready' ? `Готово обновление ${update.version}` : update.status === 'error' ? 'Обновление не установлено' : `Доступна новая версия ${update.version}`;
  document.getElementById('notice-message').textContent = update.status === 'ready' && !update.waitingToInstall ? 'Нажмите «Обновить»: приложение перезапустится, ваши данные сохранятся.' : message;
  document.getElementById('notice-update').textContent = update.status === 'downloading' ? `Загрузка ${update.percent || 0}%` : update.status === 'installing' ? 'Установка…' : update.status === 'error' ? 'Повторить' : 'Обновить';
  document.getElementById('notice-update').disabled = ['downloading', 'installing'].includes(update.status);
}
window.teacherApp.onState(render);
window.teacherApp.state().then(render);
