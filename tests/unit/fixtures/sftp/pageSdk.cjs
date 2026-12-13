/* ---------------- 页面侧 SDK ---------------- */
module.exports = `
window.__e2e = {
  props(n){ if(!n) return null; const k = Object.keys(n).find(x => x.startsWith('__reactProps$')); return k ? n[k] : null },
  ev(){ return { preventDefault(){}, stopPropagation(){}, nativeEvent:{}, clientX:240, clientY:320, button:0, buttons:0, target:null } },
  find(node, names){
    let c = node, d = 0
    while (c && d < 8) { const p = this.props(c); if (p) { for (const n of names) if (typeof p[n] === 'function') return p[n] } c = c.parentElement; d++ }
    return null
  },
  rows(){ return Array.from(document.querySelectorAll('[data-file-path]')) },
  row(name){ return this.rows().find(r => (r.textContent || '').includes(name)) || null },
  dblclick(name){ const r = this.row(name); if(!r) return 'no-row'; const f = this.find(r, ['onDoubleClick','onDblClick']); if(!f) return 'no-handler'; f(this.ev()); return 'ok' },
  ctx(name){ const r = this.row(name); if(!r) return 'no-row'; const f = this.find(r, ['onContextMenu']); if(!f) return 'no-handler'; f(this.ev()); return 'ok' },
  ctxBlank(){
    const cands = Array.from(document.querySelectorAll('.overflow-auto, .scroll-thin'))
    for (const c of cands) { const p = this.props(c); if (p && typeof p.onContextMenu === 'function') { p.onContextMenu(this.ev()); return 'ok' } }
    return 'no-blank-container'
  },
  menu(re){ const rx = new RegExp(re); const els = Array.from(document.querySelectorAll('body *')).filter(e => e.children.length <= 1 && (e.textContent||'').trim().length < 26 && rx.test((e.textContent||'').trim())); for (const el of els) { const f = this.find(el, ['onClick']); if (f) { f(this.ev()); return el.textContent.trim() } } return null },
  pickDirInModal(name){ const m = document.querySelector('.modal'); if (!m) return 'no-modal'; const els = Array.from(m.querySelectorAll('*')).filter(e => e.children.length <= 1 && (e.textContent||'').trim() === name); for (const el of els) { const f = this.find(el, ['onClick']); if (f) { f(this.ev()); return 'ok' } } return 'no-item' },
  modalDirValue(){ const i = document.querySelector('.modal input'); return i ? i.value : null },
  modalTitleHas(s){ const m = document.querySelector('.modal'); return m && (m.textContent||'').includes(s) ? 'ok' : null },
  btn(re){ const rx = new RegExp(re); const b = Array.from(document.querySelectorAll('button')).find(x => rx.test(x.getAttribute('title') || '')); if(!b) return false; b.click(); return true },
  setValue(el, v){ const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const d = Object.getOwnPropertyDescriptor(proto, 'value').set; d.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) },
  modalInput(){ return document.querySelector('.modal input') || null },
  prompt(v){ const i = this.modalInput(); if(!i) return 'no-input'; this.setValue(i, v); const b = Array.from(document.querySelectorAll('.modal button')).find(x => x.textContent.trim() === '确定'); if(!b) return 'no-confirm'; b.click(); return 'ok' },
  confirmDanger(){ const bs = Array.from(document.querySelectorAll('.modal button')); const b = bs.find(x => (x.className||'').includes('btn-danger')) || bs.find(x => x.textContent.trim() === '删除'); if(!b) return 'no-btn'; b.click(); return 'ok' },
  editorRoot(){ return document.querySelector('[data-editor-pane]') },
  editorContentEl(){ const r = this.editorRoot(); return r ? r.querySelector('.cm-content') : null },
  editorLayout(){
    const r = this.editorRoot();
    if (!r) return null;
    const scroller = r.querySelector('.cm-scroller');
    const content = r.querySelector('.cm-content');
    const gutter = r.querySelector('.cm-gutters');
    return {
      bodyH: scroller ? Math.round(scroller.getBoundingClientRect().height) : 0,
      gutterH: gutter ? Math.round(gutter.getBoundingClientRect().height) : 0,
      taH: content ? Math.round(content.getBoundingClientRect().height) : 0,
      editorH: Math.round(r.getBoundingClientRect().height)
    };
  },
  editorContent(){ const el = this.editorContentEl(); return el ? el.innerText : null },
  editorFindOpen(){
    const r = this.editorRoot();
    if (!r) return 'no-editor';
    const b = Array.from(r.querySelectorAll('button')).find(x => /查找|Find/.test(x.title));
    if (!b) return 'no-button';
    b.click();
    return 'ok';
  },
  editorFind(q){
    const r = this.editorRoot();
    if (!r) return 'no-editor';
    const i = r.querySelector('[data-editor-find-input]');
    if (!i) return 'no-input';
    this.setValue(i, q);
    return 'ok';
  },
  editorFindStatus(){
    const r = this.editorRoot();
    const s = r ? r.querySelector('[data-editor-find-status]') : null;
    return s ? (s.textContent || '').trim() : null;
  },
  editorFindNext(){
    const r = this.editorRoot();
    const b = r ? r.querySelector('[data-editor-find-next]') : null;
    if (!b || b.disabled) return 'no-next';
    b.click();
    return 'ok';
  },
  editorCloseFind(){
    const r = this.editorRoot();
    if (!r) return 'no-editor';
    const b = Array.from(r.querySelectorAll('button')).find(x => /关闭查找|Close find/.test(x.title));
    if (!b) return 'no-button';
    b.click();
    return 'ok';
  },
  editorType(v){
    const el = this.editorContentEl();
    if (!el) return 'no-editor';
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('insertText', false, v);
    return 'ok';
  },
  editorSave(){
    const r = this.editorRoot();
    if (!r) return 'no-editor';
    const b = Array.from(r.querySelectorAll('button')).find(x => /保存并关闭|保存到远端/.test(x.textContent));
    if(!b) return 'no-save';
    b.click();
    return 'ok';
  },
  editorBytes(){ const r = this.editorRoot(); return r ? Number(r.getAttribute('data-editor-bytes') || 0) : null },
  editorLines(){ const r = this.editorRoot(); return r ? Number(r.getAttribute('data-editor-lines') || 0) : null },
  editorReadMs(){ const r = this.editorRoot(); return r ? Number(r.getAttribute('data-editor-read-ms') || 0) : null },
  editorBuildMs(){ const r = this.editorRoot(); return r ? Number(r.getAttribute('data-editor-build-ms') || 0) : null },
  editorLoading(){ const r = this.editorRoot(); return r ? r.getAttribute('data-editor-loading') : null },
  editorReceived(){ const r = this.editorRoot(); return r ? Number(r.getAttribute('data-editor-received') || 0) : null },
  editorActive(){ const r = this.editorRoot(); return r ? r.getAttribute('data-editor-active') : null },
  editorDirty(){ const r = this.editorRoot(); return r ? r.getAttribute('data-editor-dirty') : null },
  editorRenderedLines(){ return document.querySelectorAll('[data-editor-pane] .cm-line').length },
  /* 精确测「点击到可编辑」：轮询会被 100ms 间隔吃掉，这里用 MutationObserver 等构建完成。 */
  editorOpenTimed(name){
    return new Promise((resolve) => {
      const t0 = performance.now();
      this.lastEditorOpenAt = t0;
      let obs = null;
      let timer = 0;
      const finish = (value) => { if (obs) obs.disconnect(); clearTimeout(timer); resolve(value) };
      const done = () => {
        const r = this.editorRoot();
        if (!r) return false;
        const buildMs = Number(r.getAttribute('data-editor-build-ms') || 0);
        const bytes = Number(r.getAttribute('data-editor-bytes') || 0);
        if (buildMs <= 0 || bytes <= 0) return false;
        finish({
          ms: Math.round(performance.now() - t0),
          bytes,
          lines: Number(r.getAttribute('data-editor-lines') || 0),
          readMs: Number(r.getAttribute('data-editor-read-ms') || 0),
          buildMs,
          rendered: document.querySelectorAll('[data-editor-pane] .cm-line').length
        });
        return true;
      };
      const row = this.row(name);
      if (!row) return finish({ error: 'no-row' });
      const handler = this.find(row, ['onDoubleClick','onDblClick']);
      if (!handler) return finish({ error: 'no-handler' });
      obs = new MutationObserver(() => { done() });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true });
      timer = setTimeout(() => finish({ timeout: true, ms: Math.round(performance.now() - t0) }), 15000);
      handler(this.ev());
      done();
    });
  },
  editorWaitLoaded(){
    const t0 = this.lastEditorOpenAt || performance.now();
    return new Promise((resolve) => {
      let obs = null;
      let timer = 0;
      const finish = (value) => { if (obs) obs.disconnect(); clearTimeout(timer); resolve(value) };
      const done = () => {
        const r = this.editorRoot();
        if (!r || r.getAttribute('data-editor-loading') !== '0') return false;
        finish({
          ms: Math.round(performance.now() - t0),
          received: Number(r.getAttribute('data-editor-received') || 0),
          size: Number(r.getAttribute('data-editor-bytes') || 0),
          lines: Number(r.getAttribute('data-editor-lines') || 0),
          streamReadMs: Number(r.getAttribute('data-editor-stream-read-ms') || 0),
          streamAppendMs: Number(r.getAttribute('data-editor-stream-append-ms') || 0),
          error: r.getAttribute('data-editor-load-error') === '1'
        });
        return true;
      };
      obs = new MutationObserver(() => { done() });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true });
      timer = setTimeout(() => finish({ timeout: true, ms: Math.round(performance.now() - t0) }), 15000);
      done();
    });
  },
  editorInsertAtCursor(v){
    const el = this.editorContentEl();
    if (!el) return null;
    el.focus();
    const sel = window.getSelection();
    if (sel && sel.rangeCount === 0) {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(true);
      sel.addRange(range);
    }
    const t0 = performance.now();
    const ok = document.execCommand('insertText', false, v);
    return { ok, ms: Math.round(performance.now() - t0) };
  },
  editorClickTab(){
    const t = document.querySelector('[data-tab-id="__editor__"]');
    if (!t) return 'no-tab';
    t.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    return 'ok';
  },
  terminalTabClick(){
    const t = Array.from(document.querySelectorAll('[data-tab-id]')).find(
      (x) => x.getAttribute('data-tab-id') !== '__editor__'
    );
    if (!t) return 'no-tab';
    t.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    return 'ok';
  },
  editorCloseTab(){
    const t = document.querySelector('[data-tab-id="__editor__"]');
    if (!t) return 'no-tab';
    const b = t.querySelector('button');
    if (!b) return 'no-btn';
    b.click();
    return 'ok';
  },
  editorConfirmCloseVisible(){ return !!document.querySelector('[data-editor-close-confirm]') },
  editorDiscardClose(){
    const b = document.querySelector('[data-editor-discard-close]');
    if (!b) return 'no-btn';
    b.click();
    return 'ok';
  },
  terminalCount(){ return document.querySelectorAll('.xterm').length },
  closeModal(){ const b = Array.from(document.querySelectorAll('.modal button')).find(x => /^(取消|关闭)$/.test(x.textContent.trim())); if(!b) return 'no-close'; b.click(); return 'ok' },
  modalOpen(){ return !!document.querySelector('.modal') },
  toastTexts(){ return Array.from(document.querySelectorAll('body *')).filter(e => e.children.length === 0 && e.closest('[data-toast], .toast')).map(e => e.textContent.trim()).slice(0, 6) },
  currentDir(){
    const els = Array.from(document.querySelectorAll('span[title]')).filter(e => (e.getAttribute('title') || '').startsWith('/'))
    /* 侧栏底部那一行显示的是当前目录，取最后一个（面板顺序靠后） */
    return els.length ? els[els.length - 1].getAttribute('title') : null
  },
  sidebarOpen(){ return Array.from(document.querySelectorAll('button')).some(b => /^上传文件/.test(b.getAttribute('title') || '')) },
  openSidebar(){ if (this.sidebarOpen()) return 'already'; const b = Array.from(document.querySelectorAll('button')).find(x => x.getAttribute('title') === '文件'); if(!b) return 'no-btn'; b.click(); return 'clicked' },
  sessionReady(){ return document.querySelectorAll('.xterm').length > 0 },
  openSession(){ const r = document.querySelector('[data-conn-id]'); if(!r) return 'no-conn'; const f = this.find(r, ['onDoubleClick','onDblClick']); if(!f) return 'no-handler'; f(this.ev()); return 'ok' },
  /* 刷新按钮的在途态可能只存在一两帧，用 MutationObserver 蹲它，别靠事后采样 */
  watchRefresh(){
    this.refreshSeen = { busy: false, disabled: false, spin: false }
    const look = () => {
      const b = Array.from(document.querySelectorAll('button')).find(x => (x.getAttribute('title') || '') === '正在刷新…')
      if (!b) return
      this.refreshSeen.busy = true
      if (b.disabled) this.refreshSeen.disabled = true
      if (b.querySelector('.animate-spin')) this.refreshSeen.spin = true
    }
    look()
    this.refreshObs = new MutationObserver(look)
    this.refreshObs.observe(document.body, { attributes: true, childList: true, subtree: true, attributeFilter: ['title', 'disabled', 'class'] })
    return 'watching'
  },
  refreshBusy(){ return this.refreshSeen || null },
  unwatchRefresh(){ if (this.refreshObs) { this.refreshObs.disconnect(); this.refreshObs = null } return 'stopped' },
  zmodemAccept(){ const b = Array.from(document.querySelectorAll('.modal button.btn-primary')).find(x => (x.textContent || '').trim() === '接收'); if (!b) return 'no-btn'; b.click(); return 'ok' },
  zmodemPanel(){ const els = Array.from(document.querySelectorAll('div')).filter(e => /(接收中|传输完成|传输失败|%$)/.test((e.textContent || '').trim()) && e.children.length <= 3); const t = els.length ? (els[els.length - 1].textContent || '').trim() : ''; return t.slice(0, 120) }
}
'sdk-ready'
`
