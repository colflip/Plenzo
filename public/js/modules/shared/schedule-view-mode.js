const STORAGE_KEY = 'plenzo:scheduleViewMode';
const listeners = new Set();

export function getScheduleViewMode() {
    let saved = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch { /* 隐私模式下 localStorage 不可用 */ }
    return saved === 'desktop' ? 'desktop' : 'mobile';
}

export function setScheduleViewMode(mode) {
    const next = mode === 'desktop' ? 'desktop' : 'mobile';
    try { localStorage.setItem(STORAGE_KEY, next); } catch { /* 同上 */ }
    listeners.forEach(fn => fn(next));
}

export function onViewModeChange(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
}

export function bindViewModeToggle(sectionId) {
    const controls = document.querySelector(`#${sectionId} .schedule-controls`);
    if (!controls || controls.querySelector('.schedule-view-mode')) return;

    const wrap = document.createElement('div');
    wrap.className = 'schedule-view-mode';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', '课表视图');

    for (const [mode, label] of [['mobile', '移动端'], ['desktop', '桌面端']]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'schedule-view-mode-btn';
        btn.dataset.mode = mode;
        btn.textContent = label;
        btn.addEventListener('click', () => setScheduleViewMode(mode));
        wrap.appendChild(btn);
    }

    controls.appendChild(wrap);
    syncViewModeToggle(sectionId);
    onViewModeChange(() => syncViewModeToggle(sectionId));
}

function syncViewModeToggle(sectionId) {
    const wrap = document.querySelector(`#${sectionId} .schedule-view-mode`);
    if (!wrap) return;
    const current = getScheduleViewMode();
    wrap.querySelectorAll('button').forEach(btn => {
        const active = btn.dataset.mode === current;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
}
