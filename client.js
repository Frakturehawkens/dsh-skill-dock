// dsh-skill-dock — browser half.
//
// Регистрирует компактный контрол в строке инструментов композера
// (слот conversation.input.left): кнопку-триггер и портал-панель со
// списком скиллов текущей сессии, сгруппированных по источнику.
// Переключатели меняют активный набор сессии через Host API
// api/skill-dock/state и api/skill-dock/set; включённый здесь скилл
// попадает в контекст модели со следующего шага.
//
// Классический браузерный скрипт (не ESM): React и ReactDOM приходят
// из таблицы общих модулей. Разметка и стили собственные, тема — только
// через CSS-переменные --dsw-* / --ds-*.

window.__ModuleLoader__.load({
  id: '@local/dsh-skill-dock',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } = React;

    const NS = 'skill-dock';
    const FOLD_KEY = 'dsh-skill-dock:fold:v1';

    // Порядок групп в панели; всё, что не описано в GROUP_KEYS, попадает в other.
    const GROUP_ORDER = ['project-dsh', 'project-agents', 'user-dsh', 'user-agents', 'bundled', 'custom', 'runtime', 'other'];
    const GROUP_KEYS = {
      'project-dsh': 'srcProjectDsh',
      'project-agents': 'srcProjectAgents',
      'user-dsh': 'srcUserDsh',
      'user-agents': 'srcUserAgents',
      bundled: 'srcBundled',
      custom: 'srcCustom',
      runtime: 'srcRuntime',
      other: 'srcOther',
    };

    // ---------- словари локали ----------
    const ru = {
      trigger: 'Скиллы',
      triggerCount: 'Скиллы {active}/{total}',
      title: 'Скиллы',
      close: 'Закрыть',
      search: 'Поиск скиллов…',
      clearSearch: 'Очистить поиск',
      loading: 'Загрузка скиллов…',
      error: 'Не удалось загрузить скиллы.',
      retry: 'Повторить',
      actionError: 'Не удалось сохранить изменение.',
      empty: 'Нет доступных скиллов.',
      searchEmpty: 'Ничего не найдено.',
      hint: 'Применится со следующего шага модели.',
      globallyDisabled: 'Отключён глобально',
      unavailable: 'Недоступен сейчас',
      count: '{active}/{total}',
      toggleSkill: 'Скилл {name}',
      srcProjectDsh: 'Проект · .dsh/skills',
      srcProjectAgents: 'Проект · .agents/skills',
      srcUserDsh: 'Пользователь · .dsh/skills',
      srcUserAgents: 'Пользователь · .agents/skills',
      srcBundled: 'Встроенные',
      srcCustom: 'Дополнительные',
      srcRuntime: 'Динамические',
      srcOther: 'Прочие',
    };
    const en = {
      trigger: 'Skills',
      triggerCount: 'Skills {active}/{total}',
      title: 'Skills',
      close: 'Close',
      search: 'Search skills…',
      clearSearch: 'Clear search',
      loading: 'Loading skills…',
      error: "Couldn't load skills.",
      retry: 'Retry',
      actionError: "Couldn't save the change.",
      empty: 'No skills available.',
      searchEmpty: 'No matches.',
      hint: 'Applies from the next model step.',
      globallyDisabled: 'Disabled globally',
      unavailable: 'Currently unavailable',
      count: '{active}/{total}',
      toggleSkill: 'Skill {name}',
      srcProjectDsh: 'Project · .dsh/skills',
      srcProjectAgents: 'Project · .agents/skills',
      srcUserDsh: 'User · .dsh/skills',
      srcUserAgents: 'User · .agents/skills',
      srcBundled: 'Bundled',
      srcCustom: 'Custom',
      srcRuntime: 'Runtime',
      srcOther: 'Other',
    };
    const zh = {
      trigger: '技能',
      triggerCount: '技能 {active}/{total}',
      title: '技能',
      close: '关闭',
      search: '搜索技能…',
      clearSearch: '清除搜索',
      loading: '正在加载技能…',
      error: '无法加载技能。',
      retry: '重试',
      actionError: '无法保存更改。',
      empty: '暂无可用技能。',
      searchEmpty: '没有匹配的技能。',
      hint: '从下一次模型步骤起生效。',
      globallyDisabled: '已全局禁用',
      unavailable: '当前不可用',
      count: '{active}/{total}',
      toggleSkill: '技能 {name}',
      srcProjectDsh: '项目 · .dsh/skills',
      srcProjectAgents: '项目 · .agents/skills',
      srcUserDsh: '用户 · .dsh/skills',
      srcUserAgents: '用户 · .agents/skills',
      srcBundled: '内置',
      srcCustom: '自定义',
      srcRuntime: '运行时',
      srcOther: '其他',
    };

    // ---------- стили (только токены темы, без литеральных цветов) ----------
    const CSS = `
.skd-trigger{display:inline-flex;align-items:center;gap:6px;height:28px;max-width:240px;min-width:0;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer}
.skd-trigger-glyph{display:inline-flex;align-items:center;flex:none;color:var(--dsw-alias-label-tertiary)}
.skd-trigger-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.skd-panel{position:fixed;z-index:1100;box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden;border:0;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-primary);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-panel);font:inherit}
.skd-head{display:flex;align-items:center;gap:8px;padding:12px 10px 10px 14px;flex:none}
.skd-title{flex:1;min-width:0;margin:0;font-size:14px;line-height:20px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.skd-count{flex:none;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:17px;font-variant-numeric:tabular-nums}
.skd-close{display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;cursor:pointer}
.skd-search-row{flex:none;padding:0 12px 10px}
.skd-search{box-sizing:border-box;width:100%;height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);outline:none;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}
.skd-search::placeholder{color:var(--dsw-alias-label-tertiary)}
.skd-list{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 6px 6px}
.skd-group-toggle{display:flex;align-items:center;gap:6px;width:100%;padding:7px 8px 5px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;line-height:16px;font-weight:600;text-align:left;cursor:pointer}
.skd-chevron{flex:none;width:12px;height:12px;transition:transform 120ms var(--ds-ease-in-out,ease-in-out)}
.skd-group-toggle[aria-expanded="true"] .skd-chevron{transform:rotate(90deg)}
.skd-group-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.skd-group-count{flex:none;font-variant-numeric:tabular-nums;font-weight:500}
.skd-group-list{margin:0;padding:0;list-style:none}
.skd-row{display:flex;align-items:center;gap:10px;padding:7px 8px;border-radius:var(--dsw-radius-sm)}
.skd-row-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.skd-name-line{display:flex;align-items:center;gap:5px;min-width:0}
.skd-name{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:12px;line-height:17px}
.skd-lock{display:inline-flex;align-items:center;flex:none;color:var(--dsw-alias-label-tertiary)}
.skd-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.skd-desc{display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:17px}
.skd-switch{position:relative;box-sizing:border-box;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer}
.skd-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}
.skd-switch:disabled{opacity:.5;cursor:default}
.skd-switch-thumb{display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb);transition:transform 120ms ease,background-color 120ms ease}
.skd-switch[aria-checked="true"] .skd-switch-thumb{background:var(--dsw-alias-label-primary-foreground);transform:translateX(16px)}
.skd-note{flex:none;margin:0;padding:12px 14px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.skd-error,.skd-foot-error{color:var(--dsw-alias-state-error-primary)}
.skd-retry{margin-left:6px;padding:0;border:0;background:transparent;color:var(--dsw-alias-state-business-primary);font:inherit;font-weight:600;text-decoration:underline;cursor:pointer}
.skd-foot{flex:none;margin:0;padding:9px 14px;border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}
.skd-trigger:focus-visible,.skd-close:focus-visible,.skd-group-toggle:focus-visible,.skd-retry:focus-visible,.skd-search:focus-visible,.skd-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
@media(hover:hover){.skd-trigger:hover:not(:disabled),.skd-close:hover,.skd-group-toggle:hover{background:var(--dsw-alias-interactive-bg-hover)}}
@media(pointer:coarse){.skd-search{font-size:16px}}
`;

    // ---------- вспомогательные функции ----------

    /** Создать единственный тег стилей плагина; существующий чужой экземпляр не дублируем. */
    function ensureStyle() {
      if (typeof document === 'undefined') return undefined;
      const tag = `${NS}/styles`;
      const selector = `style[data-plugin-css=${JSON.stringify(tag)}]`;
      if (document.querySelector(selector) !== null) return undefined;
      const style = document.createElement('style');
      style.dataset.plugin = NS;
      style.dataset.pluginCss = tag;
      style.textContent = CSS;
      document.head.appendChild(style);
      return style;
    }

    /** POST на same-origin API плагина; разбираем JSON даже при ошибочном статусе. */
    async function api(path, body) {
      const response = await fetch(`api/skill-dock/${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body === undefined ? {} : body),
      });
      let data;
      try {
        data = await response.json();
      } catch {
        data = undefined;
      }
      if (data === null || typeof data !== 'object' || data.ok !== true) {
        throw new Error(data?.error?.message ?? `HTTP ${String(response.status)}`);
      }
      return data.value;
    }

    /** Известный ли это идентификатор группы (не наследуемое свойство объекта). */
    function isGroupId(value) {
      return typeof value === 'string' && Object.prototype.hasOwnProperty.call(GROUP_KEYS, value) === true;
    }

    /** Прочитать свёрнутые группы; битые/чужие данные трактуем как «всё развёрнуто». */
    function readCollapsed() {
      try {
        const raw = JSON.parse(localStorage.getItem(FOLD_KEY) ?? 'null');
        if (raw === null || typeof raw !== 'object' || raw.v !== 1 || Array.isArray(raw.collapsed) !== true) {
          return new Set();
        }
        return new Set(raw.collapsed.filter((source) => typeof source === 'string' && GROUP_ORDER.includes(source) === true));
      } catch {
        return new Set();
      }
    }

    /** Сохранить только явно свёрнутые известные группы. */
    function writeCollapsed(collapsed) {
      try {
        localStorage.setItem(FOLD_KEY, JSON.stringify({
          v: 1,
          collapsed: [...collapsed].filter((source) => GROUP_ORDER.includes(source) === true),
        }));
      } catch {
        // Хранилище недоступно (приватный режим, квота) — состояние останется до перезагрузки.
      }
    }

    const MARGIN = 8;
    const GAP = 8;
    const MAX_PANEL_HEIGHT = 432;
    const FLIP_AT = 240;

    /**
     * Геометрия fixed-панели относительно viewport. По умолчанию открываем
     * вверх (низ привязан к верху карточки композера, чтобы панель не
     * перекрывала поле ввода); вниз переворачиваем только если сверху тесно,
     * а снизу просторнее. Возвращаем px-числа для inline-стилей.
     */
    function place(trigger) {
      const rect = trigger.getBoundingClientRect();
      const card = typeof trigger.closest === 'function' ? trigger.closest('[data-composer-card]') : null;
      const anchor = card !== null ? card.getBoundingClientRect() : rect;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(380, vw - 16);
      const left = Math.min(Math.max(MARGIN, rect.left + rect.width / 2 - width / 2), vw - width - MARGIN);
      const above = Math.max(0, anchor.top - GAP - MARGIN);
      const below = Math.max(0, vh - anchor.bottom - GAP - MARGIN);
      const flip = above < Math.min(MAX_PANEL_HEIGHT, FLIP_AT) && below > above;
      const maxHeight = Math.min(MAX_PANEL_HEIGHT, flip ? below : above);
      return flip === true
        ? { left, width, top: anchor.bottom + GAP, maxHeight }
        : { left, width, bottom: vh - anchor.top + GAP, maxHeight };
    }

    /** Автофокус в поле поиска нужен только на точных указателях (не на touch). */
    function shouldAutofocusSearch() {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
      if (window.matchMedia('(pointer: fine)')?.matches === true) return true;
      if (window.matchMedia('(pointer: coarse)')?.matches === true) return false;
      return true;
    }

    let uidCounter = 0;
    /** Локальный уникальный префикс id для aria-controls/listId инстанса панели. */
    function nextUid() {
      uidCounter += 1;
      return `skd-${String(uidCounter)}`;
    }

    // ---------- иконки (наследуют currentColor) ----------
    const Glyph = h('svg', {
      width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false',
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    },
      h('path', { d: 'M8 2.2 13.4 5 8 7.8 2.6 5 8 2.2Z' }),
      h('path', { d: 'M2.6 8 8 10.8 13.4 8' }),
      h('path', { d: 'M2.6 11 8 13.8 13.4 11' })
    );

    const CloseIcon = h('svg', {
      width: 13, height: 13, viewBox: '0 0 14 14', 'aria-hidden': 'true', focusable: 'false',
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round',
    },
      h('path', { d: 'M3.5 3.5l7 7M10.5 3.5l-7 7' })
    );

    const LockIcon = h('svg', {
      width: 11, height: 11, viewBox: '0 0 12 12', 'aria-hidden': 'true', focusable: 'false',
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
    },
      h('rect', { x: 2.5, y: 5.5, width: 7, height: 5, rx: 1 }),
      h('path', { d: 'M4 5.5V4a2 2 0 0 1 4 0v1.5' })
    );

    // ---------- компоненты ----------

    /**
     * Одна строка навыка: не кнопка (внутри неё есть кнопка-switch),
     * имя и описание в одну строку с обрезкой, справа переключатель.
     */
    function SkillRow({ skill, busyName, actionPending, onToggle, t }) {
      const globallyDisabled = skill.globallyDisabled === true;
      const busy = busyName === skill.name;
      const label = globallyDisabled === true
        ? `${t('toggleSkill', { name: skill.name })} — ${t('globallyDisabled')}`
        : t('toggleSkill', { name: skill.name });
      const title = globallyDisabled === true
        ? t('globallyDisabled')
        : skill.available !== true ? t('unavailable') : undefined;
      const description = typeof skill.description === 'string' ? skill.description : '';

      return h('li', { className: 'skd-row' },
        h('div', { className: 'skd-row-copy' },
          h('div', { className: 'skd-name-line' },
            h('span', { className: 'skd-name', title: skill.name }, skill.name),
            globallyDisabled === true
              ? h('span', { className: 'skd-lock', title: t('globallyDisabled') },
                  LockIcon,
                  // Визуально скрытый текст для скринридеров (дублирует aria-label переключателя).
                  h('span', { className: 'skd-sr' }, t('globallyDisabled'))
                )
              : undefined
          ),
          description !== ''
            ? h('span', { className: 'skd-desc', title: description }, description)
            : undefined
        ),
        h('button', {
          type: 'button',
          role: 'switch',
          className: 'skd-switch',
          'aria-checked': skill.active === true,
          'aria-label': label,
          'aria-busy': busy === true ? true : undefined,
          title,
          // Блокируем только глобально отключённые и на время записи;
          // available сам по себе не блокирует (Host считает его эквивалентом).
          disabled: skill.globallyDisabled === true || busyName !== null || actionPending === true,
          onClick: () => onToggle(skill),
        },
          h('span', { className: 'skd-switch-thumb', 'aria-hidden': 'true' })
        )
      );
    }

    /**
     * Триггер в строке композера и портал-панель со списком скиллов.
     * Пропсы слота: sessionId и t (из locale-опции регистрации).
     */
    function SkillDock(props) {
      const { sessionId, t } = props;

      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState(null);
      const [actionError, setActionError] = useState(null);
      const [busyName, setBusyName] = useState(null);
      const [query, setQuery] = useState('');
      const [open, setOpen] = useState(false);
      const [position, setPosition] = useState(null);
      const [collapsed, setCollapsed] = useState(readCollapsed);

      const mountedRef = useRef(true);
      const triggerRef = useRef(null);
      const panelRef = useRef(null);
      const searchRef = useRef(null);
      const sessionRef = useRef(sessionId);
      const loadTokenRef = useRef(0);
      const busyTokenRef = useRef(0);
      const uidRef = useRef(null);
      const searchAutofocusRef = useRef(false);

      if (uidRef.current === null) uidRef.current = nextUid();
      const uid = uidRef.current;
      const panelId = `${uid}-panel`;

      // Актуальный id сессии для асинхронных колбэков: поздний ответ старой
      // сессии не должен перезаписать состояние новой.
      sessionRef.current = sessionId;

      const actionPending = busyName !== null;

      /**
       * Загрузить снимок состояния сессии. Каждый вызов получает токен;
       * применяется только ответ последнего актуального запроса этой сессии.
       */
      const load = useCallback(async () => {
        const requestedSession = sessionId;
        const token = ++loadTokenRef.current;
        if (typeof requestedSession !== 'string' || requestedSession === '') {
          // Без валидного sessionId Host не дёргаем.
          if (mountedRef.current === true) {
            setLoading(false);
            setError(null);
          }
          return;
        }
        const stillCurrent = () =>
          mountedRef.current === true &&
          sessionRef.current === requestedSession &&
          loadTokenRef.current === token;
        setLoading(true);
        setError(null);
        try {
          const value = await api('state', { sessionId: requestedSession });
          if (stillCurrent() !== true) return;
          setData(value);
          setActionError(null);
        } catch (cause) {
          if (stillCurrent() !== true) return;
          setError(String(cause?.message ?? cause));
        } finally {
          if (stillCurrent() === true) setLoading(false);
        }
      }, [sessionId]);

      const loadRef = useRef(load);
      loadRef.current = load;

      // После размонтирования игнорируем любые поздние setState.
      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
        };
      }, []);

      /** Закрыть панель; при restoreFocus === true вернуть фокус на триггер. */
      const close = useCallback((restoreFocus) => {
        setOpen(false);
        setPosition(null);
        if (restoreFocus === true) {
          queueMicrotask(() => {
            triggerRef.current?.focus();
          });
        }
      }, []);

      /** Монтирование и смена сессии: сброс локального состояния и загрузка. */
      useEffect(() => {
        busyTokenRef.current += 1;
        setData(null);
        setError(null);
        setActionError(null);
        setBusyName(null);
        setQuery('');
        setLoading(false);
        void load();
      }, [load]);

      /** Каждое открытие заново запрашивает состояние у Host (данные при этом не сбрасываем). */
      useEffect(() => {
        if (open !== true) return undefined;
        void loadRef.current();
        return undefined;
      }, [open]);

      /** Позиционирование: при открытии, resize окна, visualViewport и изменении триггера. */
      useLayoutEffect(() => {
        if (open !== true) return undefined;
        const trigger = triggerRef.current;
        if (trigger === null) return undefined;
        const update = () => {
          setPosition(place(trigger));
        };
        update();
        window.addEventListener('resize', update);
        const viewport = window.visualViewport;
        if (viewport !== null && viewport !== undefined) {
          viewport.addEventListener('resize', update);
        }
        let observer;
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(update);
          observer.observe(trigger);
          const card = typeof trigger.closest === 'function' ? trigger.closest('[data-composer-card]') : null;
          if (card !== null && card !== trigger) observer.observe(card);
        }
        return () => {
          window.removeEventListener('resize', update);
          if (viewport !== null && viewport !== undefined) {
            viewport.removeEventListener('resize', update);
          }
          if (observer !== undefined) observer.disconnect();
        };
      }, [open]);

      /** Escape (кроме IME-композиции) и клик вне триггера/панели закрывают панель. */
      useEffect(() => {
        if (open !== true) return undefined;
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return;
          if (event.isComposing === true) return;
          event.preventDefault();
          close(true);
        };
        const onOutsidePointer = (event) => {
          const target = event.target;
          if (typeof Node === 'undefined' || target instanceof Node !== true) return;
          if (triggerRef.current !== null && triggerRef.current.contains(target) === true) return;
          if (panelRef.current !== null && panelRef.current.contains(target) === true) return;
          close(false);
        };
        document.addEventListener('keydown', onKeyDown);
        document.addEventListener('pointerdown', onOutsidePointer);
        document.addEventListener('mousedown', onOutsidePointer);
        return () => {
          document.removeEventListener('keydown', onKeyDown);
          document.removeEventListener('pointerdown', onOutsidePointer);
          document.removeEventListener('mousedown', onOutsidePointer);
        };
      }, [open, close]);

      /** Один автофокус на открытие: в поиск на точном указателе, когда поле уже отрисовано. */
      useEffect(() => {
        if (open !== true) {
          searchAutofocusRef.current = false;
          return;
        }
        if (searchAutofocusRef.current === true) return;
        if (shouldAutofocusSearch() !== true) {
          searchAutofocusRef.current = true;
          return;
        }
        const search = searchRef.current;
        if (search === null) return;
        searchAutofocusRef.current = true;
        search.focus();
      }, [open, position, data, loading, error]);

      /** Свернуть/развернуть группу и сохранить только явно свёрнутые группы. */
      const toggleGroup = useCallback((source) => {
        if (isGroupId(source) !== true) return;
        const next = new Set(collapsed);
        if (next.has(source) === true) next.delete(source);
        else next.add(source);
        writeCollapsed(next);
        setCollapsed(next);
      }, [collapsed]);

      /**
       * Оптимистично переключить навык: сразу обновляем строку и счётчик,
       * затем подтверждаем значение ответом Host или откатываем точный снимок.
       */
      const onToggle = useCallback(async (skill) => {
        if (data === null || busyName !== null) return;
        if (skill === null || typeof skill !== 'object') return;
        if (skill.globallyDisabled === true) return;
        const name = skill.name;
        const enabled = skill.active !== true;
        const requestedSession = sessionId;
        const before = data;
        const skills = Array.isArray(before.skills) === true ? before.skills : [];
        const optimisticSkills = skills.map((item) =>
          item !== null && typeof item === 'object' && item.name === name
            ? { ...item, active: enabled }
            : item);
        const optimistic = {
          ...before,
          skills: optimisticSkills,
          activeCount: optimisticSkills.filter((item) => item?.active === true).length,
        };

        // Мутация важнее незавершённых загрузок: их поздний снимок не должен
        // затереть оптимистичное состояние или подтверждённый ответ set.
        loadTokenRef.current += 1;
        const token = ++busyTokenRef.current;
        setLoading(false);
        setBusyName(name);
        setActionError(null);
        setData(optimistic);
        try {
          const value = await api('set', { sessionId: requestedSession, name, enabled });
          if (mountedRef.current !== true || sessionRef.current !== requestedSession || busyTokenRef.current !== token) return;
          setData(value);
        } catch (cause) {
          if (mountedRef.current !== true || sessionRef.current !== requestedSession || busyTokenRef.current !== token) return;
          setData(before);
          setActionError(String(cause?.message ?? cause));
        } finally {
          if (mountedRef.current === true && sessionRef.current === requestedSession && busyTokenRef.current === token) {
            setBusyName(null);
          }
        }
      }, [data, busyName, sessionId]);

      const needle = query.trim().toLowerCase();
      const searching = needle !== '';

      /** Сгруппированный (по GROUP_ORDER) список с учётом поиска по name/description. */
      const groups = useMemo(() => {
        const skills = Array.isArray(data?.skills) === true ? data.skills : [];
        const matched = needle === ''
          ? skills
          : skills.filter((skill) =>
              String(skill?.name ?? '').toLowerCase().includes(needle) === true ||
              String(skill?.description ?? '').toLowerCase().includes(needle) === true);
        const buckets = new Map(GROUP_ORDER.map((source) => [source, []]));
        for (const skill of matched) {
          if (skill === null || typeof skill !== 'object') continue;
          const source = isGroupId(skill.source) === true ? skill.source : 'other';
          buckets.get(source).push(skill);
        }
        return GROUP_ORDER
          .filter((source) => buckets.get(source).length > 0)
          .map((source) => ({ source, skills: buckets.get(source) }));
      }, [data, needle]);

      const total = data?.total ?? 0;
      const activeCount = data?.activeCount ?? 0;
      const label = data !== null
        ? t('triggerCount', { active: activeCount, total })
        : t('trigger');

      const onTriggerClick = () => {
        if (open === true) {
          close(false);
          return;
        }
        setPosition(null);
        setOpen(true);
      };

      const trigger = h('button', {
        ref: triggerRef,
        type: 'button',
        className: 'skd-trigger',
        title: t('title'),
        'aria-haspopup': 'dialog',
        'aria-expanded': open === true,
        'aria-controls': open === true ? panelId : undefined,
        onClick: onTriggerClick,
      },
        h('span', { className: 'skd-trigger-glyph', 'aria-hidden': 'true' }, Glyph),
        h('span', { className: 'skd-trigger-label' }, label)
      );

      let portal;
      if (open === true && position !== null) {
        const retryButton = h('button', {
          type: 'button',
          className: 'skd-retry',
          onClick: () => {
            void load();
          },
        }, t('retry'));

        let body;
        if (data === null && loading === true) {
          body = h('div', { className: 'skd-note', role: 'status' }, t('loading'));
        } else if (error !== null) {
          body = h('div', { className: 'skd-note skd-error', role: 'alert' },
            t('error'),
            retryButton
          );
        } else if (data === null) {
          // Нет валидной сессии — API не вызывался, показывать нечего.
          body = null;
        } else if (total === 0) {
          body = h('div', { className: 'skd-note' }, t('empty'));
        } else if (groups.length === 0) {
          // Каталог не пуст, но поиск не нашёл совпадений.
          body = h('div', { className: 'skd-note' }, t('searchEmpty'));
        } else {
          body = h('div', { className: 'skd-list' },
            groups.map((group) => {
              // Во время поиска показываем найденные группы развёрнутыми,
              // не меняя сохранённую свёрнутость.
              const expanded = searching === true || collapsed.has(group.source) !== true;
              const listId = `${uid}-list-${group.source}`;
              return h('section', { className: 'skd-group', key: group.source },
                h('button', {
                  type: 'button',
                  className: 'skd-group-toggle',
                  'aria-expanded': expanded,
                  'aria-controls': listId,
                  onClick: () => toggleGroup(group.source),
                },
                  h('svg', {
                    className: 'skd-chevron', viewBox: '0 0 12 12', 'aria-hidden': 'true', focusable: 'false',
                  },
                    h('path', {
                      d: 'M4.5 2.5 8 6l-3.5 3.5',
                      fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
                    })
                  ),
                  h('span', { className: 'skd-group-label' }, t(GROUP_KEYS[group.source])),
                  h('span', { className: 'skd-group-count' }, String(group.skills.length))
                ),
                h('ul', { className: 'skd-group-list', id: listId, hidden: expanded !== true },
                  group.skills.map((skill) =>
                    h(SkillRow, {
                      key: skill.name,
                      skill,
                      busyName,
                      actionPending,
                      onToggle,
                      t,
                    }))
                )
              );
            })
          );
        }

        const panel = h('div', {
          ref: panelRef,
          id: panelId,
          className: 'skd-panel',
          role: 'dialog',
          'aria-label': t('title'),
          // Кастомный оверлей вне зон перетаскивания окна: исключаем его
          // из draggable-области (macOS Desktop, DSH 0.2.2-rc.1+).
          'data-window-drag-exclude': true,
          style: {
            left: position.left,
            width: position.width,
            maxHeight: position.maxHeight,
            ...(position.top !== undefined ? { top: position.top } : { bottom: position.bottom }),
          },
        },
          h('div', { className: 'skd-head' },
            h('h2', { className: 'skd-title' }, t('title')),
            data !== null
              ? h('span', { className: 'skd-count' }, t('count', { active: activeCount, total }))
              : undefined,
            h('button', {
              type: 'button',
              className: 'skd-close',
              'aria-label': t('close'),
              title: t('close'),
              onClick: () => close(true),
            }, CloseIcon)
          ),
          data !== null && total > 0
            ? h('div', { className: 'skd-search-row' },
                h('input', {
                  ref: searchRef,
                  type: 'search',
                  className: 'skd-search',
                  value: query,
                  'aria-label': t('search'),
                  placeholder: t('search'),
                  autoComplete: 'off',
                  spellCheck: false,
                  onChange: (event) => setQuery(event.target.value),
                })
              )
            : undefined,
          body,
          actionError !== null
            ? h('p', { className: 'skd-note skd-foot-error', role: 'alert' }, actionError)
            : undefined,
          h('p', { className: 'skd-foot' }, t('hint'))
        );

        if (typeof document !== 'undefined') {
          portal = ReactDOM.createPortal(panel, document.body);
        }
      }

      return h(React.Fragment, null, trigger, portal);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const style = ensureStyle();
        if (style !== undefined) {
          ctx.effect(() => () => {
            style.remove();
          }, 'skill-dock: styles');
        }
        ctx.effect(() => ctx.locale.register(NS, { ru, en, zh }), 'skill-dock: locale');
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'skill-dock',
          order: 20,
          locale: NS,
        }, SkillDock));
      },
    };
  },
});
