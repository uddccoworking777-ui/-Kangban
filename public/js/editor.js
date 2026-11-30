// 網站編輯器（只在管理員的編輯模式載入）
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const csrf = window.CMS.csrf;
  const changes = {};
  const status = $('[data-cms-status]');
  const dirty = () => Object.keys(changes).length > 0;
  const mark = (key, value) => {
    changes[key] = value;
    status.textContent = `${Object.keys(changes).length} 項修改未儲存`;
    status.classList.add('on');
  };
  const api = async (url, body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '儲存失敗');
    return data;
  };
  const save = async () => {
    if (!dirty()) return true;
    status.textContent = '儲存中…';
    try {
      await api('/admin/cms/save', { changes });
      for (const k of Object.keys(changes)) delete changes[k];
      status.textContent = '已儲存 ✓';
      setTimeout(() => !dirty() && (status.textContent = ''), 2000);
      return true;
    } catch (e) {
      status.textContent = e.message;
      alert(e.message);
      return false;
    }
  };
  addEventListener('beforeunload', (e) => {
    if (dirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
      e.preventDefault();
      save();
    }
  });
  $('[data-cms-save]').addEventListener('click', save);
  $('[data-cms-discard]').addEventListener('click', () => {
    if (!dirty() || confirm('確定放棄所有未儲存的修改？')) {
      for (const k of Object.keys(changes)) delete changes[k];
      location.reload();
    }
  });
  $('[data-cms-exit]').addEventListener('click', async (e) => {
    if (dirty()) {
      e.preventDefault();
      if (await save()) location.href = e.currentTarget.href;
    }
  });

  // ---------- 文字 ----------
  const supportsPlain = (() => {
    const d = document.createElement('div');
    d.contentEditable = 'plaintext-only';
    return d.contentEditable === 'plaintext-only';
  })();
  $$('[data-edit-text]').forEach((el) => {
    el.contentEditable = supportsPlain ? 'plaintext-only' : 'true';
    el.spellcheck = false;
    el.classList.add('cms-editable');
    const multi = el.tagName === 'P';
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !multi && !e.shiftKey) {
        e.preventDefault();
        el.blur();
      }
    });
    el.addEventListener('paste', (e) => {
      e.preventDefault();
      document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
    });
    el.addEventListener('click', (e) => e.preventDefault());
    el.addEventListener('input', () => mark(el.dataset.editText, el.innerText.replace(/\n$/, '')));
    if (el.dataset.raw !== undefined) {
      // 含有 {{代碼}} 的文字：編輯時顯示代碼，沒改就恢復顯示實際值
      const shown = el.innerHTML;
      el.title = '這段文字包含自動帶入的資料（例如 {{free_shipping_threshold}}），保留代碼就會自動更新';
      el.addEventListener('focus', () => (el.innerText = el.dataset.raw));
      el.addEventListener('blur', () => {
        if (!(el.dataset.editText in changes)) el.innerHTML = shown;
      });
    }
  });

  // ---------- 圖文編輯 ----------
  const rtb = $('[data-rtb]');
  let richEl = null;
  $$('[data-edit-html]').forEach((el) => {
    el.contentEditable = 'true';
    el.classList.add('cms-editable', 'cms-rich');
    el.addEventListener('focus', () => {
      richEl = el;
      rtb.hidden = false;
    });
    el.addEventListener('input', () => mark(el.dataset.editHtml, { html: el.innerHTML }));
    el.addEventListener('click', (e) => e.target.closest('a') && e.preventDefault());
  });
  document.addEventListener('focusin', (e) => {
    if (!e.target.closest('[data-edit-html]') && !e.target.closest('[data-rtb]')) rtb.hidden = true;
  });
  rtb.addEventListener('mousedown', (e) => e.target.tagName !== 'SELECT' && e.preventDefault());
  let savedRange = null;
  document.addEventListener('selectionchange', () => {
    const sel = getSelection();
    if (sel.rangeCount && richEl && richEl.contains(sel.anchorNode)) savedRange = sel.getRangeAt(0).cloneRange();
  });
  rtb.querySelector('[data-fs-select]').addEventListener('change', (e) => {
    const v = e.target.value;
    e.target.value = '';
    if (!richEl || !savedRange || savedRange.collapsed) return alert('請先在內容中選取要調整的文字');
    const frag = savedRange.extractContents();
    frag.querySelectorAll('[class^="fs-"]').forEach((x) => x.replaceWith(...x.childNodes));
    if (v === '0') savedRange.insertNode(frag);
    else {
      const span = document.createElement('span');
      span.className = 'fs-' + v;
      span.append(frag);
      savedRange.insertNode(span);
    }
    mark(richEl.dataset.editHtml, { html: richEl.innerHTML });
    richEl.focus();
  });
  rtb.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cmd]');
    if (!b || !richEl) return;
    const cmd = b.dataset.cmd;
    if (['h2', 'h3', 'p'].includes(cmd)) document.execCommand('formatBlock', false, cmd);
    else if (cmd === 'createLink') {
      const url = prompt('連結網址（例如 /shop 或 https://…）');
      if (url) document.execCommand('createLink', false, url);
    } else document.execCommand(cmd);
    mark(richEl.dataset.editHtml, { html: richEl.innerHTML });
  });

  // ---------- 連結／按鈕 ----------
  const linkDlg = $('#cms-link-dialog');
  const pick = linkDlg.querySelector('[name=pick]');
  fetch('/admin/cms/targets')
    .then((r) => r.json())
    .then((t) => {
      for (const [label, items] of Object.entries(t)) {
        const g = document.createElement('optgroup');
        g.label = label;
        for (const it of items) g.append(new Option(it.title, it.url));
        pick.append(g);
      }
    });
  pick.addEventListener('change', () => pick.value && (linkDlg.querySelector('[name=href]').value = pick.value));
  const linkState = (el) => changes[el.dataset.editLink] || { text: el.dataset.linkTextless !== undefined ? '' : el.innerText.trim(), href: el.getAttribute('href') || '', newTab: el.target === '_blank', size: el.dataset.btnSize || '', variant: el.dataset.btnVariant || '' };
  const applyBtnStyle = (el, v) => {
    if (!el.classList.contains('btn')) return;
    el.classList.remove('btn-sm', 'btn-lg', 'btn-primary', 'btn-outline');
    if (v.size === 'sm') el.classList.add('btn-sm');
    if (v.size === 'lg' || (!v.size && el.dataset.origSize === 'lg')) el.classList.add('btn-lg');
    el.classList.add(v.variant ? 'btn-' + v.variant : el.dataset.origVariant || 'btn-primary');
  };
  $$('a.btn[data-edit-link]').forEach((el) => {
    el.dataset.origSize = el.classList.contains('btn-lg') && !el.dataset.btnSize ? 'lg' : '';
    el.dataset.origVariant = el.dataset.btnVariant ? '' : el.classList.contains('btn-outline') ? 'btn-outline' : 'btn-primary';
  });
  const openLink = (el) => {
    const v = linkState(el);
    const f = linkDlg.querySelector('form');
    const textless = el.dataset.linkTextless !== undefined;
    linkDlg.querySelector('[data-link-text-row]').hidden = textless;
    linkDlg.querySelector('[data-btn-opts]').hidden = !el.classList.contains('btn');
    f.text.value = v.text;
    f.href.value = v.href;
    f.newTab.checked = v.newTab;
    f.size.value = v.size || '';
    f.variant.value = v.variant || '';
    pick.value = '';
    linkDlg.returnValue = '';
    linkDlg.showModal();
    linkDlg.onclose = () => {
      if (linkDlg.returnValue !== 'ok') return;
      const nv = { text: textless ? '' : f.text.value.trim(), href: f.href.value.trim(), newTab: f.newTab.checked, size: f.size.value, variant: f.variant.value };
      if (!textless) el.textContent = nv.text;
      applyBtnStyle(el, nv);
      el.setAttribute('href', nv.href || '#');
      mark(el.dataset.editLink, nv);
    };
  };
  $$('[data-edit-link]').forEach((el) => {
    el.classList.add('cms-link');
    if (el.dataset.linkTextless !== undefined || el.querySelector('[data-edit-text]')) {
      // 整張卡片是連結、裡面的文字另外可編輯：加一個「連結」小按鈕
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'cms-chip';
      chip.textContent = '編輯連結';
      chip.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openLink(el);
      });
      el.style.position ||= 'relative';
      el.append(chip);
      el.addEventListener('click', (e) => e.preventDefault());
    } else {
      el.title = '點一下修改按鈕文字與連結';
      el.addEventListener('click', (e) => {
        e.preventDefault();
        openLink(el);
      });
    }
  });

  // ---------- 圖片 ----------
  const imgDlg = $('#cms-img-dialog');
  const openImg = (current, apply) => {
    const f = imgDlg.querySelector('form');
    f.reset();
    imgDlg.querySelector('.cms-preview').src = current;
    imgDlg.querySelector('[data-img-note]').textContent = '';
    imgDlg.returnValue = '';
    imgDlg.showModal();
    imgDlg.onclose = async () => {
      if (imgDlg.returnValue !== 'ok') return;
      let url = f.url.value.trim();
      if (f.file.files[0]) {
        const fd = new FormData();
        fd.append('file', f.file.files[0]);
        status.textContent = '上傳中…';
        const res = await fetch('/admin/cms/upload?_csrf=' + encodeURIComponent(csrf), { method: 'POST', body: fd });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return alert(data.error || '上傳失敗');
        url = data.url;
        status.textContent = '';
      }
      if (url) apply(url);
    };
  };
  $$('img[data-edit-img]').forEach((img) => {
    img.classList.add('cms-img');
    img.title = '點一下更換圖片';
    img.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openImg(img.src, (url) => {
        img.src = url;
        mark(img.dataset.editImg, url);
      });
    });
  });
  $$('[data-edit-bg]').forEach((el) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cms-chip cms-chip-bg';
    b.textContent = '更換背景圖';
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = (getComputedStyle(el).backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1] || '';
      openImg(cur, (url) => {
        el.style.backgroundImage = `url('${url}')`;
        mark(el.dataset.editBg, url);
      });
    });
    el.style.position ||= 'relative';
    el.append(b);
  });

  // ---------- 區塊操作 ----------
  const blockApi = async (body) => {
    if (dirty() && !(await save())) return;
    try {
      await api('/admin/cms/block', body);
      location.reload();
    } catch (e) {
      alert(e.message);
    }
  };
  $$('[data-block-op]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const blockEl = b.closest('[data-block-index]');
      const pageId = b.closest('[data-page-id]').dataset.pageId;
      const op = b.dataset.blockOp;
      if (op === 'delete' && !confirm(b.dataset.sys ? '刪除這個首頁內建區塊？\n之後可以用「＋ 新增區塊」→「加回首頁內建區塊」加回來，文字和圖片都會保留。' : '確定刪除這個區塊？刪除後無法復原。')) return;
      if (op === 'remove-slide' && !confirm('刪除這張主視覺圖片？')) return;
      if (op === 'remove-item' && !confirm('確定移除這一項？')) return;
      blockApi({ pageId, op, at: blockEl.dataset.blockIndex, to: b.dataset.to, field: b.dataset.field });
    })
  );
  $$('[data-block-set]').forEach((s) =>
    s.addEventListener('change', () => {
      const blockEl = s.closest('[data-block-index]');
      blockApi({ pageId: s.closest('[data-page-id]').dataset.pageId, op: 'set', at: blockEl.dataset.blockIndex, field: s.dataset.blockSet, to: s.value });
    })
  );
  const addDlg = $('#cms-add-dialog');
  $$('[data-block-add]').forEach((b) =>
    b.addEventListener('click', () => {
      addDlg.returnValue = '';
      addDlg.showModal();
      addDlg.onclose = () => {
        const type = addDlg.returnValue;
        if (!type || type === 'cancel') return;
        blockApi({ pageId: b.closest('[data-page-id]').dataset.pageId, op: 'add', at: b.dataset.blockAdd, type });
      };
    })
  );

  // ---------- 刪除／復原版面區塊（首頁原本的區塊、頁尾保障列） ----------
  $$('[data-section-op]').forEach((b) =>
    b.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = b.closest('[data-section]').dataset.section;
      const hide = b.dataset.sectionOp === 'hide';
      if (hide && !confirm(`刪除「${b.dataset.label}」？\n刪除後顧客就看不到；在編輯模式可以隨時「復原」。`)) return;
      if (dirty() && !(await save())) return;
      const list = new Set(window.CMS.hidden || []);
      if (hide) list.add(id);
      else list.delete(id);
      try {
        await api('/admin/cms/save', { changes: { 'layout.hidden': JSON.stringify([...list]) } });
        location.reload();
      } catch (err) {
        alert(err.message);
      }
    })
  );

  // ===================== 元素工具列：拖曳、字級、對齊 =====================
  const SIZES = [12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 36, 40, 48, 56, 64, 72];
  const tb = document.createElement('div');
  tb.className = 'cms-itb';
  tb.innerHTML = `
    <button class="cms-drag" draggable="true" title="按住拖曳，可以移到上面或下面、拖到左／中／右對齊">⠿ 拖曳</button>
    <span class="cms-fs"><button data-fs="-1" title="字變小">A−</button><b data-fs-val>16</b><button data-fs="1" title="字變大">A＋</button></span>
    <span class="cms-al"><button data-al="left" title="靠左">左</button><button data-al="center" title="置中">中</button><button data-al="right" title="靠右">右</button></span>
    <button data-reset title="恢復預設的字級與對齊">重設</button>`;
  tb.hidden = true;
  document.body.append(tb);
  let cur = null;
  let hideTimer = null;
  const itemOf = (el) => el && el.closest && el.closest('[data-flow-item]');
  const place = () => {
    if (!cur) return;
    const r = cur.getBoundingClientRect();
    tb.style.top = scrollY + r.top - tb.offsetHeight - 4 + 'px';
    tb.style.left = Math.max(8, scrollX + r.left) + 'px';
  };
  const fsOf = (el) => Number(el.dataset.fs) || Math.round(parseFloat(getComputedStyle(el.dataset.flowKind === 'btn' ? el.querySelector('a') : el).fontSize));
  const showFor = (el) => {
    clearTimeout(hideTimer);
    if (cur && cur !== el) cur.classList.remove('cms-item-on');
    cur = el;
    el.classList.add('cms-item-on');
    const kind = el.dataset.flowKind;
    tb.querySelector('.cms-fs').hidden = kind === 'img';
    tb.querySelector('[data-fs-val]').textContent = fsOf(el) + 'px';
    tb.querySelectorAll('[data-al]').forEach((b) => b.classList.toggle('on', b.dataset.al === (el.dataset.al || '')));
    tb.hidden = false;
    place();
  };
  const hideSoon = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (dragging) return;
      tb.hidden = true;
      cur && cur.classList.remove('cms-item-on');
      cur = null;
    }, 350);
  };
  document.addEventListener('mouseover', (e) => {
    if (e.target.closest('.cms-itb')) return clearTimeout(hideTimer);
    const it = itemOf(e.target);
    if (it && it.closest('.cms-flow')) showFor(it);
    else if (cur) hideSoon();
  });
  document.addEventListener('focusin', (e) => {
    const it = itemOf(e.target);
    if (it) showFor(it);
  });
  addEventListener('scroll', place, { passive: true });
  addEventListener('resize', place);

  const setFs = (el, px) => {
    const key = el.dataset.flowItem;
    if (px) {
      el.dataset.fs = px;
      el.classList.add('has-fs');
      el.style.setProperty('--fs', px + 'px');
      if (el.dataset.flowKind === 'btn') el.querySelector('a').style.fontSize = 'var(--fs)';
    } else {
      delete el.dataset.fs;
      el.classList.remove('has-fs');
      el.style.removeProperty('--fs');
      if (el.dataset.flowKind === 'btn') el.querySelector('a').style.fontSize = '';
    }
    mark(key + '__fs', px ? String(px) : '');
  };
  const setAl = (el, al) => {
    const kind = el.dataset.flowKind;
    const flex = al === 'left' ? 'flex-start' : al === 'right' ? 'flex-end' : al ? 'center' : '';
    if (kind === 'btn') el.style.justifyContent = flex;
    else if (kind === 'img') el.style.alignSelf = flex;
    else el.style.textAlign = al || '';
    if (al) el.dataset.al = al;
    else delete el.dataset.al;
    mark(el.dataset.flowItem + '__al', al || '');
  };
  tb.addEventListener('mousedown', (e) => e.target.closest('.cms-drag') || e.preventDefault());
  tb.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !cur) return;
    if (b.dataset.fs) {
      const now = fsOf(cur);
      const list = Number(b.dataset.fs) > 0 ? SIZES.filter((x) => x > now) : SIZES.filter((x) => x < now).reverse();
      if (list[0]) setFs(cur, list[0]);
    } else if (b.dataset.al) setAl(cur, b.dataset.al === cur.dataset.al ? '' : b.dataset.al);
    else if (b.hasAttribute('data-reset')) setFs(cur, 0), setAl(cur, '');
    showFor(cur);
  });

  // ===================== 拖曳元素：上下換位置、左／中／右對齊 =====================
  let dragging = null;
  const guide = document.createElement('div');
  guide.className = 'cms-guide';
  guide.hidden = true;
  const zones = document.createElement('div');
  zones.className = 'cms-zones';
  zones.innerHTML = '<span>靠左</span><span>置中</span><span>靠右</span>';
  zones.hidden = true;
  document.body.append(guide, zones);
  const itemsIn = (flow) => [...flow.children].filter((c) => c.dataset.flowItem && !c.hidden).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  let dropAt = null;
  tb.querySelector('.cms-drag').addEventListener('dragstart', (e) => {
    if (!cur) return e.preventDefault();
    dragging = { el: cur, flow: cur.parentElement };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'cms-item');
    try {
      e.dataTransfer.setDragImage(cur, 10, 10);
    } catch {}
    cur.classList.add('cms-dragging');
    const r = dragging.flow.getBoundingClientRect();
    Object.assign(zones.style, { top: scrollY + r.top + 'px', left: scrollX + r.left + 'px', width: r.width + 'px', height: r.height + 'px' });
    zones.hidden = false;
  });
  document.addEventListener('dragover', (e) => {
    if (!dragging || blockDrag) return;
    const flow = dragging.flow;
    const fr = flow.getBoundingClientRect();
    if (e.clientX < fr.left - 40 || e.clientX > fr.right + 40 || e.clientY < fr.top - 60 || e.clientY > fr.bottom + 60) {
      guide.hidden = true;
      dropAt = null;
      return;
    }
    e.preventDefault();
    const list = itemsIn(flow).filter((x) => x !== dragging.el);
    let i = list.findIndex((x) => e.clientY < x.getBoundingClientRect().top + x.getBoundingClientRect().height / 2);
    if (i < 0) i = list.length;
    const third = (e.clientX - fr.left) / fr.width;
    const al = third < 0.33 ? 'left' : third > 0.67 ? 'right' : 'center';
    dropAt = { i, al, list };
    const y = list.length ? (i < list.length ? list[i].getBoundingClientRect().top - 3 : list[list.length - 1].getBoundingClientRect().bottom + 2) : fr.top;
    Object.assign(guide.style, { top: scrollY + y + 'px', left: scrollX + fr.left + 'px', width: fr.width + 'px' });
    guide.hidden = false;
    zones.querySelectorAll('span').forEach((z, k) => z.classList.toggle('on', ['left', 'center', 'right'][k] === al));
  });
  document.addEventListener('drop', (e) => {
    if (!dragging || blockDrag || !dropAt) return;
    e.preventDefault();
    const { i, al, list } = dropAt;
    list.splice(i, 0, dragging.el);
    list.forEach((x, k) => {
      x.style.order = k + 1;
      mark(x.dataset.flowItem + '__ord', String(k + 1));
    });
    setAl(dragging.el, al);
  });
  document.addEventListener('dragend', () => {
    if (dragging) dragging.el.classList.remove('cms-dragging');
    dragging = null;
    dropAt = null;
    guide.hidden = true;
    zones.hidden = true;
    blockDrag = null;
    $$('.cms-block-drop').forEach((x) => x.classList.remove('cms-block-drop', 'before', 'after'));
    if (cur) showFor(cur);
  });

  // ===================== 拖曳區塊：調整區塊順序 =====================
  let blockDrag = null;
  $$('.cms-bar').forEach((bar) => {
    const h = document.createElement('button');
    h.type = 'button';
    h.className = 'cms-bdrag';
    h.draggable = true;
    h.title = '按住拖曳，移到其他位置';
    h.textContent = '⠿ 拖曳';
    bar.prepend(h);
    h.addEventListener('dragstart', (e) => {
      const block = bar.closest('[data-block-index]');
      blockDrag = { from: Number(block.dataset.blockIndex), pageId: block.closest('[data-page-id]').dataset.pageId, el: block };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', 'cms-block');
      block.classList.add('cms-dragging');
    });
  });
  document.addEventListener('dragover', (e) => {
    if (!blockDrag) return;
    const block = e.target.closest && e.target.closest('[data-block-index]');
    $$('.cms-block-drop').forEach((x) => x !== block && x.classList.remove('cms-block-drop', 'before', 'after'));
    if (!block || block.closest('[data-page-id]').dataset.pageId !== blockDrag.pageId) return;
    e.preventDefault();
    const r = block.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    block.classList.add('cms-block-drop');
    block.classList.toggle('after', after);
    block.classList.toggle('before', !after);
    blockDrag.target = Number(block.dataset.blockIndex) + (after ? 1 : 0);
  });
  document.addEventListener('drop', async (e) => {
    if (!blockDrag || blockDrag.target === undefined) return;
    e.preventDefault();
    const { from, target, pageId } = blockDrag;
    const to = target > from ? target - 1 : target;
    blockDrag = null;
    if (to === from) return;
    await blockApi({ pageId, op: 'move', at: from, to });
  });
})();
