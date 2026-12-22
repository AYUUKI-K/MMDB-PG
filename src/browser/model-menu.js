// Model names come from the backend. Only write them to text nodes and labels.
const panelEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

export function attachModelMenu(el, actions) {
  const menu = el('modelMenu');
  const rows = el('modelRows');
  const search = el('modelSearch');
  const defaults = { favorites: [], favoritesOnly: false, regular: true, extended: true, hiddenEfforts: [] };
  const pageSize = 40;
  let source;
  let draft;
  let dirty = false;
  let limit = pageSize;
  let view;
  let feedback = '';
  const reset = preferences => {
    draft = {
      ...preferences,
      favorites: [...preferences.favorites],
      hiddenEfforts: [...preferences.hiddenEfforts],
    };
  };
  const element = (tag, text) => {
    const item = rows.ownerDocument.createElement(tag);
    item.textContent = text;
    return item;
  };
  function edit() {
    feedback = '';
    dirty = true;
    paintControls();
  }
  function renderRows() {
    if (!source || !menu.open) return;
    const names = new Set(source.models);
    const selected = new Set(draft.favorites);
    const query = search.value.trim().toLowerCase();
    const all = [...new Set([...selected, ...names])].filter(id => id.toLowerCase().includes(query));
    const lines = [];
    const change = (id, operation) => {
      const index = draft.favorites.indexOf(id);
      if (index < 0) draft.favorites.push(id);
      else if (!operation) draft.favorites.splice(index, 1);
      else {
        draft.favorites.splice(index, 1);
        draft.favorites.splice(index + operation, 0, id);
      }
      edit();
      renderRows();
      // Keep the current row reachable after reordering, including for keyboard users.
      const row = Array.from(rows.children).find(item => item.dataset.model === id);
      const button = row?.children[operation < 0 ? 1 : operation > 0 ? 2 : 0];
      (button?.disabled ? row.children[0] : button)?.focus();
    };
    for (const id of all.slice(0, limit)) {
      const line = element('li', '');
      line.dataset.model = id;
      const favorite = selected.has(id);
      const toggle = element('button', '');
      toggle.className = 'model-toggle';
      toggle.setAttribute('aria-label', `收藏 ${id}`);
      toggle.setAttribute('aria-pressed', String(favorite));
      toggle.append(element('span', favorite ? '★' : '☆'), element('span', id + (names.has(id) ? '' : '（暂不可用）')));
      toggle.disabled = view.menuSaving || (!favorite && selected.size >= 512);
      toggle.onclick = () => change(id, 0);
      line.append(toggle);
      if (favorite) {
        const index = draft.favorites.indexOf(id);
        for (const step of [-1, 1]) {
          const move = element('button', step < 0 ? '↑' : '↓');
          move.setAttribute('aria-label', `${step < 0 ? '上移' : '下移'} ${id}`);
          move.disabled = view.menuSaving || index + step < 0 || index + step >= selected.size;
          move.onclick = () => change(id, step);
          line.append(move);
        }
      }
      lines.push(line);
    }
    rows.replaceChildren(...lines);
    el('modelEmpty').hidden = all.length > 0;
    el('modelMore').hidden = all.length <= limit;
    el('modelMore').textContent = `显示更多（${Math.min(limit, all.length)}/${all.length}）`;
  }

  function paintControls() {
    const saving = !!view.menuSaving;
    const invalid = !draft.regular && !draft.extended
      ? '请至少显示一种模型类型。'
      : draft.favoritesOnly && !draft.favorites.length
        ? '请先收藏至少一个模型。' : '';
    for (const name of ['favoritesOnly', 'regular', 'extended']) {
      el(name).setAttribute('aria-pressed', String(draft[name]));
      el(name).disabled = saving;
    }
    for (const effort of panelEfforts) {
      el(effort).setAttribute('aria-pressed', String(!draft.hiddenEfforts.includes(effort)));
      el(effort).disabled = saving;
    }
    el('toggleEfforts').disabled = saving;
    el('toggleEfforts').textContent = draft.hiddenEfforts.length === panelEfforts.length ? '全部显示' : '全部隐藏';
    el('favoriteCount').textContent = `已收藏 ${draft.favorites.length}`;
    el('undoMenu').disabled = saving || !dirty;
    el('defaultMenu').disabled = saving;
    el('saveMenu').disabled = saving || !dirty || !!invalid || !!view.busy || !!view.activating;
    el('saveMenu').textContent = saving ? '保存中…' : '保存列表';
    el('menuFeedback').textContent = invalid || feedback ||
      (dirty ? view.busy ? '生成结束后可以保存。' : '尚未保存，保存后请在酒馆刷新模型列表。' : '');
  }

  for (const name of ['favoritesOnly', 'regular', 'extended']) {
    el(name).onclick = () => {
      draft[name] = !draft[name];
      edit();
    };
  }
  for (const effort of panelEfforts) {
    el(effort).onclick = () => {
      const hidden = new Set(draft.hiddenEfforts);
      if (hidden.has(effort)) hidden.delete(effort);
      else hidden.add(effort);
      draft.hiddenEfforts = panelEfforts.filter(value => hidden.has(value));
      edit();
    };
  }
  el('toggleEfforts').onclick = () => {
    draft.hiddenEfforts = draft.hiddenEfforts.length === panelEfforts.length ? [] : [...panelEfforts];
    edit();
  };
  search.value = '';
  search.oninput = () => {
    limit = pageSize;
    rows.scrollTop = 0;
    renderRows();
  };
  el('modelMore').onclick = () => {
    limit += pageSize;
    renderRows();
  };
  menu.ontoggle = renderRows;
  el('refreshCatalog').onclick = () => actions.refreshCatalog?.();
  el('saveMenu').onclick = () => actions.saveModelMenu?.(draft);
  el('undoMenu').onclick = () => {
    reset(source.preferences);
    dirty = false;
    feedback = '';
    renderRows();
    paintControls();
  };
  el('defaultMenu').onclick = () => {
    reset(defaults);
    edit();
    renderRows();
  };

  return (current, patch) => {
    const redraw = source !== current.modelMenu || Object.hasOwn(patch, 'menuSaving');
    view = current;
    menu.hidden = view.connectionBlock === 'headless';
    const connected = view.link === 'connected';
    source = view.modelMenu;
    el('modelControls').hidden = !source;
    el('refreshCatalog').disabled = !source || !connected || view.menuRefreshing || view.menuSaving;
    el('refreshCatalog').textContent = view.menuRefreshing ? '刷新中…' : '刷新目录';
    if (!source) {
      dirty = false;
      feedback = '';
      search.value = '';
      rows.replaceChildren();
      el('menuSummary').textContent = connected ? '需更新后台' : '未连接';
      el('catalogFeedback').textContent = connected ? '请更新本地后台以管理模型列表。' : '请先连接本地服务。';
      return;
    }
    const state = {
      unavailable: '待同步',
      invalid: '解析失败',
      ready: view.catalogError ? '显示上次结果' : '已同步',
      stale: '已过期',
    }[source.state] ?? '待同步';
    const updated = source.updatedAt
      ? new Date(source.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '暂无';
    const scope = source.fallback ? '收藏暂不可用，已显示备用列表。' : '';
    el('menuSummary').textContent = `${view.menuRefreshing ? '同步中' : view.catalogError ? '同步异常' : state} · ${source.visibleCount} 项`;
    el('catalogFeedback').textContent = [
      `${state} · 上次成功 ${updated}`, view.catalogError, view.catalogNotice, scope,
    ].filter(Boolean).join(' ');
    if (patch.menuSaved || !dirty) {
      if (redraw || !draft) reset(source.preferences);
      dirty = false;
    }
    if (patch.menuSaved) feedback = '已保存。请回到酒馆重新获取模型列表。';
    else if (patch.menuError) feedback = patch.menuError;
    else if (patch.menuSaving) feedback = '';
    if (redraw) renderRows();
    paintControls();
  };
}
