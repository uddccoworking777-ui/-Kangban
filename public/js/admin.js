(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];

  // 整列可點
  $$('tr[data-href]').forEach((tr) =>
    tr.addEventListener('click', (e) => {
      if (e.target.closest('a,button,input,select,label')) return;
      location.href = tr.dataset.href;
    })
  );

  // 刪除前確認
  $$('[data-confirm]').forEach((b) => b.addEventListener('click', (e) => { if (!confirm(b.dataset.confirm)) e.preventDefault(); }));

  // 下拉選單變更即送出
  $$('[data-autosubmit]').forEach((s) => s.addEventListener('change', () => s.form.submit()));

  // 重設密碼
  $$('form[data-prompt-password]').forEach((f) =>
    f.addEventListener('submit', (e) => {
      const pw = prompt('請輸入新密碼（至少 8 個字元）');
      if (!pw || pw.length < 8) { e.preventDefault(); if (pw) alert('密碼至少 8 個字元'); return; }
      f.password.value = pw;
    })
  );

  // 批次選取
  const bulk = $('form[data-bulk]');
  if (bulk) {
    const bar = $('.bulk-bar', bulk);
    const update = () => {
      const n = $$('input[name=ids]:checked', bulk).length;
      bar.hidden = !n;
      $('[data-bulk-count]', bulk).textContent = n;
    };
    $('[data-check-all]', bulk)?.addEventListener('change', (e) => { $$('input[name=ids]', bulk).forEach((c) => (c.checked = e.target.checked)); update(); });
    bulk.addEventListener('change', update);
  }

  // 圖表提示
  $$('[data-chart]').forEach((chart) => {
    const tip = $('.tip', chart);
    $$('.bar-g', chart).forEach((g) => {
      const show = () => {
        const r = g.getBoundingClientRect(), c = chart.getBoundingClientRect();
        tip.textContent = g.dataset.tip.replace(/｜/g, '　');
        tip.style.left = r.left - c.left + r.width / 2 + 'px';
        tip.style.top = Math.max(30, g.querySelector('.bar')?.getBoundingClientRect().top - c.top || r.height) + 'px';
        tip.hidden = false;
      };
      g.addEventListener('mouseenter', show);
      g.addEventListener('mouseleave', () => (tip.hidden = true));
      g.addEventListener('touchstart', show, { passive: true });
    });
  });

  // 點一下複製
  $$('.copy').forEach((c) => c.addEventListener('click', () => { navigator.clipboard?.writeText(c.textContent.trim()); c.title = '已複製'; }));
})();

(() => {
  const csrf = document.querySelector('meta[name="csrf-token"]')?.content;
  // 按 / 聚焦全站搜尋
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
      e.preventDefault();
      document.querySelector('.gsearch input')?.focus();
    }
  });
  // 商品列表直接改庫存
  document.querySelectorAll('[data-stock]').forEach((inp) => {
    let last = inp.value;
    const save = async () => {
      if (inp.value === last) return;
      const res = await fetch(`/admin/products/${inp.dataset.stock}/stock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-CSRF-Token': csrf },
        body: new URLSearchParams({ stock: inp.value }),
      });
      if (res.ok) {
        last = inp.value;
        inp.classList.add('saved');
        setTimeout(() => inp.classList.remove('saved'), 1200);
      } else alert('儲存失敗');
    };
    inp.addEventListener('click', (e) => e.stopPropagation());
    inp.addEventListener('change', save);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
  });
  // 插入尺寸表範本
  document.querySelector('[data-insert-size]')?.addEventListener('click', () => {
    const ta = document.querySelector('[data-size-chart]');
    if (ta.value.trim() && !confirm('會覆蓋目前的尺寸表內容，確定嗎？')) return;
    ta.value = '<table>\n<thead><tr><th>尺寸</th><th>量測部位周長</th></tr></thead>\n<tbody>\n<tr><td>S</td><td>__–__ cm</td></tr>\n<tr><td>M</td><td>__–__ cm</td></tr>\n<tr><td>L</td><td>__–__ cm</td></tr>\n</tbody>\n</table>';
  });
})();

// 商品表單：AI 搜尋優化「自動產生建議」
(() => {
  const btn = document.querySelector('[data-geo-suggest]');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const res = await fetch('/admin/geo/suggest/' + btn.dataset.geoSuggest);
    if (!res.ok) return alert('產生失敗');
    const sug = await res.json();
    const form = btn.closest('form');
    const keys = ['meta_description', 'summary', 'faq'].filter((k) => form[k]);
    const filled = keys.filter((k) => form[k].value.trim());
    const overwrite = filled.length ? confirm('有些欄位已經有內容。\n按「確定」全部換成建議內容；按「取消」只填入空白的欄位。') : true;
    for (const k of keys) if (overwrite || !form[k].value.trim()) form[k].value = sug[k];
    btn.textContent = '已填入，記得儲存';
  });
  document.querySelectorAll('[data-count]').forEach((t) => {
    const hint = document.createElement('span');
    hint.className = 'hint';
    const upd = () => (hint.textContent = `目前 ${t.value.length} 字` + (t.value.length && (t.value.length < 70 || t.value.length > 160) ? '（建議 70–150 字）' : ''));
    t.after(hint);
    t.addEventListener('input', upd);
    upd();
  });
})();

// 商品圖片：一次加入多張（拖曳、多選、貼上），加入後立即上傳並顯示；可拖曳排序
(() => {
  const drop = document.querySelector('[data-img-drop]');
  const grid = document.querySelector('[data-img-grid]');
  if (!drop || !grid) return;
  const input = drop.querySelector('[data-img-input]');
  const status = drop.querySelector('[data-img-status]');
  const csrf = document.querySelector('meta[name="csrf-token"]')?.content;
  const OK = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const markMain = () => grid.querySelectorAll('.img-item').forEach((it) => it.classList.toggle('is-main', !!it.querySelector('input[type=radio]:checked')));
  grid.addEventListener('change', (e) => e.target.name === 'main_image' && markMain());

  let total = 0, done = 0, failed = [];
  const show = () => {
    status.hidden = false;
    status.classList.toggle('has-err', failed.length > 0);
    status.textContent = done < total ? `上傳中… ${done}／${total}` : `已加入 ${total - failed.length} 張，記得按「儲存」` + (failed.length ? `；${failed.length} 張失敗：${failed.join('、')}` : '');
  };
  async function uploadOne(file) {
    const item = document.createElement('div');
    item.className = 'img-item is-uploading';
    item.innerHTML = `<img src="${URL.createObjectURL(file)}" alt=""><span class="faint">上傳中…</span>`;
    grid.append(item);
    try {
      if (!OK.includes(file.type)) throw new Error('格式不支援');
      if (file.size > 5 * 1024 * 1024) throw new Error('超過 5MB');
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/admin/cms/upload', { method: 'POST', headers: { 'X-CSRF-Token': csrf }, body: fd });
      const r = await res.json().catch(() => ({}));
      if (!res.ok || !r.url) throw new Error(r.error || '上傳失敗');
      const first = !grid.querySelector('input[name=main_image]:checked');
      item.className = 'img-item';
      item.draggable = true;
      item.title = '可拖曳調整順序';
      item.innerHTML = `<img src="${esc(r.url)}" alt=""><input type="hidden" name="images" value="${esc(r.url)}">` +
        `<label class="inline"><input type="radio" name="main_image" value="${esc(r.url)}"${first ? ' checked' : ''}> 主圖</label>` +
        `<label class="inline"><input type="checkbox" name="remove_images" value="${esc(r.url)}"> 移除</label>`;
      markMain();
    } catch (e) {
      item.remove();
      failed.push(`${file.name || '圖片'}（${e.message}）`);
    }
    done++;
    show();
  }
  async function addFiles(list) {
    const files = [...list].filter((f) => f && f.type && f.type.startsWith('image/'));
    if (!files.length) return;
    if (done >= total) (total = 0), (done = 0), (failed = []);
    total += files.length;
    show();
    const queue = files.slice();
    const worker = async () => { while (queue.length) await uploadOne(queue.shift()); };
    await Promise.all([worker(), worker(), worker()]); // 同時上傳 3 張
  }
  drop.querySelector('[data-img-pick]').addEventListener('click', () => input.click());
  input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(), drop.classList.add('is-over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('is-over')));
  drop.addEventListener('drop', (e) => { e.preventDefault(); addFiles(e.dataTransfer.files); });
  // 檔案拖到頁面其他地方時，不要讓瀏覽器直接打開圖片
  window.addEventListener('dragover', (e) => e.dataTransfer.types.includes('Files') && e.preventDefault());
  window.addEventListener('drop', (e) => e.dataTransfer.types.includes('Files') && !drop.contains(e.target) && (e.preventDefault(), addFiles(e.dataTransfer.files)));
  // 貼上（游標不在文字欄位時）
  document.addEventListener('paste', (e) => {
    if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable]')) return;
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) e.preventDefault(), addFiles(files);
  });

  // 拖曳排序
  let dragging = null;
  grid.addEventListener('dragstart', (e) => {
    dragging = e.target.closest('.img-item');
    if (!dragging) return;
    dragging.classList.add('is-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', '');
  });
  grid.addEventListener('dragover', (e) => {
    if (!dragging) return;
    e.preventDefault();
    const over = e.target.closest('.img-item');
    if (!over || over === dragging) return;
    const r = over.getBoundingClientRect();
    over[e.clientX > r.left + r.width / 2 ? 'after' : 'before'](dragging);
  });
  grid.addEventListener('dragend', () => { dragging?.classList.remove('is-dragging'); dragging = null; });
  grid.addEventListener('drop', (e) => dragging && e.preventDefault());
})();
