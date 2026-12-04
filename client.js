/**
 * Client half of the sidebar Git badge.
 *
 * The tag is about the requirement one conversation is working on, not about
 * the whole project: in the my-project repository every requirement lives in its own
 * `reqs/<云效编号>/` directory, and the Host resolves which one a Session means
 * from that Session's own log.
 *
 * Two seats read one shared store:
 *
 * - `sidebar.session.row.trailing` draws a small outlined tag to the right of
 *   the row's time label: 待提交 (that directory has uncommitted changes),
 *   待推送 (clean, but local commits touch it and are not pushed), 待拉取
 *   (clean, but incoming commits touch it), or 无变更 (nothing to commit, push,
 *   or pull in it). The row hides that strip while it is hovered, exactly like
 *   the timestamp it follows.
 * - `sidebar.session.row.hover` names the requirement directory and repeats the
 *   counters inside the row's hover card, where the terse tag has room to
 *   explain. The card is dark in both themes, so it uses the card's own tokens.
 *
 * One poll asks for every mounted row at once; a row that unmounts releases its
 * interest, so a collapsed list, a hidden window, or a closed Session stops the
 * work.
 */

window.__ModuleLoader__.load({
  id: 'dsh-requirement-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect } = React;

    /** Locale namespace of every string this plugin draws. */
    const NS = 'gitBadge';
    /** Authenticated Host route that reads the working trees. */
    const STATUS_PATH = '/api/git-badge/status';
    /** Authenticated Host route behind the requirement panel. */
    const WORK_ITEM_PATH = '/api/git-badge/workitem';
    /** Poll interval used before the Host has reported its own. */
    const DEFAULT_REFRESH_MS = 15000;
    /** Lower and upper bounds for the Host-reported interval. */
    const MIN_REFRESH_MS = 3000;
    const MAX_REFRESH_MS = 300000;
    /** One status read may not outlive this, or the next poll starts over it. */
    const REQUEST_TIMEOUT_MS = 10000;
    /** Follow-up interval while the Host is still resolving rows' requirements. */
    const PENDING_RETRY_MS = 1200;

    /** Every visible string, in the two locales the app ships. */
    const TEXT = {
      en: {
        'badge.dirty': 'Dirty',
        'badge.ahead': 'Unpushed',
        'badge.behind': 'Behind',
        'badge.clean': 'Clean',
        'hover.dirty': 'To commit · {n} changes',
        'hover.ahead': 'To push · {n} commits',
        'hover.behind': 'To pull · {n} commits behind',
        'hover.clean': 'No changes',
        'hover.branch': 'branch {branch}',
        'panel.button': 'Requirement',
        'panel.title': 'This conversation’s requirement',
        'panel.refresh': 'Refresh',
        'panel.rename': 'Use the work item title',
        'panel.close': 'Close',
        'panel.loading': 'Reading…',
        'panel.empty': 'This conversation never names a requirement directory.',
        'panel.pending': 'Still reading the conversation log…',
        'panel.unconfigured': 'Set `token` and `organizationId` in this plugin’s config to read Yunxiao work items.',
        'panel.unauthorized': 'Yunxiao refused the configured token.',
        'panel.failed': 'Yunxiao did not answer; the requirement and repository state below is still current.',
        'panel.assignee': 'Owner {name}',
        'panel.repo': 'Repository',
        'panel.renamed': 'Renamed to the work item title.',
        'panel.renameFailed': 'Rename failed: {message}',
        'panel.unchanged': 'This conversation already has that title.',
        'panel.updated': 'Updated {time}',
        'panel.others': 'Also mentioned: {list}',
      },
      zh: {
        'badge.dirty': '待提交',
        'badge.ahead': '待推送',
        'badge.behind': '待拉取',
        'badge.clean': '无变更',
        'hover.dirty': '待提交 · {n} 处改动',
        'hover.ahead': '待推送 · {n} 个提交',
        'hover.behind': '待拉取 · 落后 {n} 个提交',
        'hover.clean': '无变更',
        'hover.branch': '分支 {branch}',
        'panel.button': '需求',
        'panel.title': '本对话的需求',
        'panel.refresh': '获取最新状态',
        'panel.rename': '用云效标题重命名',
        'panel.close': '关闭',
        'panel.loading': '读取中…',
        'panel.empty': '这个对话里没有识别到需求目录。',
        'panel.pending': '还在读取对话日志…',
        'panel.unconfigured': '在本插件配置里填 `token` 与 `organizationId` 才能读取云效工作项。',
        'panel.unauthorized': '云效拒绝了这个 token。',
        'panel.failed': '云效没有返回结果；下面的需求与仓库状态仍是最新的。',
        'panel.assignee': '负责人 {name}',
        'panel.repo': '仓库',
        'panel.renamed': '已改为云效工作项标题（去掉方括号标注）。',
        'panel.renameFailed': '重命名失败：{message}',
        'panel.unchanged': '这个对话已经是这个标题了。',
        'panel.updated': '更新于 {time}',
        'panel.others': '另外提到：{list}',
      },
    };

    /** States that draw a tag. */
    const BADGE_KEYS = {
      dirty: 'badge.dirty',
      ahead: 'badge.ahead',
      behind: 'badge.behind',
      clean: 'badge.clean',
    };

    /**
     * Tag text colour per state. These are the app's own semantic steps: the
     * warning amber for uncommitted work, the business accent for a requirement
     * out of sync with its remote, and the same tertiary rank the row's
     * timestamp uses for "nothing to do" — so the quietest state never outshines
     * the information beside it.
     */
    const BADGE_COLORS = {
      dirty: 'var(--dsw-alias-state-warn-primary)',
      ahead: 'var(--dsw-alias-state-business-primary)',
      behind: 'var(--dsw-alias-state-business-primary)',
      clean: 'var(--dsw-alias-label-tertiary)',
    };

    /** Outline per state: the state colour when it asks for something, the neutral outline otherwise. */
    const BADGE_BORDERS = {
      dirty: 'var(--dsw-alias-state-warn-primary)',
      ahead: 'var(--dsw-alias-state-business-primary)',
      behind: 'var(--dsw-alias-state-business-primary)',
      clean: 'var(--dsw-alias-border-l4)',
    };

    /**
     * The tag itself, in the shape the app's own tags use (capsule, 11px, weight
     * 500) so it reads as a status tag rather than as a second word of the title.
     */
    const TAG_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      flex: 'none',
      height: 16,
      padding: '0 4px',
      border: '1px solid transparent',
      borderRadius: 8,
      fontSize: 11,
      lineHeight: '14px',
      fontWeight: 500,
      whiteSpace: 'nowrap',
      boxSizing: 'border-box',
    };

    /** Hover-card row, matching the card's own 12px/20px status lines. */
    const HOVER_STYLE = {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      fontSize: 12,
      lineHeight: '20px',
      color: 'var(--dsw-alias-hovercard-label-tertiary, var(--dsw-alias-label-secondary))',
    };

    /** A long requirement or branch name wraps inside the card instead of widening it. */
    const HOVER_TEXT_STYLE = { minWidth: 0, overflowWrap: 'anywhere' };

    /**
     * Remove bracketed annotations from a title: 【…】, […], 〔…〕, ［…］.
     * Parentheses are left alone, because they can carry meaning the user wrote.
     * @param text - raw title.
     * @returns the title without bracketed segments, with spacing collapsed.
     */
    function stripBrackets(text) {
      return String(text ?? '')
        .replace(/【[^】]*】/gu, ' ')
        .replace(/\[[^\]]*\]/gu, ' ')
        .replace(/〔[^〕]*〕/gu, ' ')
        .replace(/［[^］]*］/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
    }

    /**
     * The title the rename action installs: the Yunxiao work item's subject
     * without its bracketed annotations, and without the requirement number
     * (that lives in its own tag). The conversation's own title is only the
     * fallback, for when the work item title is unavailable or empty.
     * @param workItemTitle - the work item subject.
     * @param current - the conversation's current title.
     * @returns the cleaned title, or an empty string when nothing is usable.
     */
    function renameTitle(workItemTitle, current) {
      return stripBrackets(workItemTitle) || stripBrackets(current);
    }

    /** Merge marker: a transient Host failure keeps whatever the row already shows. */
    const KEEP = Symbol('keep');

    /**
     * Clamp the Host's poll interval.
     * @param value - interval reported by the Host.
     * @returns a usable interval in milliseconds.
     */
    function clampRefresh(value) {
      const number = Number(value);
      if (!Number.isFinite(number)) return DEFAULT_REFRESH_MS;
      return Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, Math.round(number)));
    }

    /**
     * Turn one Host record into the frozen value a row selects.
     * @param record - Host record for one Session.
     * @returns the record the components read, `KEEP` after a transient failure,
     * or undefined when no tag applies.
     */
    function recordOf(record) {
      if (record === null || typeof record !== 'object') return undefined;
      // A timeout or an unreadable index says nothing about the tree, so a row
      // keeps its last answer instead of blinking out for one poll.
      if (record.state === 'error') return KEEP;
      const state = typeof record.state === 'string' ? record.state : 'none';
      if (BADGE_KEYS[state] === undefined) return undefined;
      return Object.freeze({
        state,
        requirement: typeof record.requirement === 'string' && record.requirement !== '' ? record.requirement : undefined,
        branch: typeof record.branch === 'string' && record.branch !== '' ? record.branch : undefined,
        changed: Number.isFinite(record.changed) ? record.changed : 0,
        ahead: Number.isFinite(record.ahead) ? record.ahead : 0,
        behind: Number.isFinite(record.behind) ? record.behind : 0,
      });
    }

    /**
     * Whether two frozen records are the same value, so an unchanged poll
     * publishes no new snapshot.
     * @param left - previous record.
     * @param right - incoming record.
     * @returns true when every rendered field matches.
     */
    function sameRecord(left, right) {
      if (left === right) return true;
      if (left === undefined || right === undefined) return false;
      return left.state === right.state && left.requirement === right.requirement
        && left.branch === right.branch && left.changed === right.changed
        && left.ahead === right.ahead && left.behind === right.behind;
    }

    /**
     * One shared status store: interest per Session row, one poll for all of
     * them, and an immutable snapshot every row selects from.
     * @returns the snapshot source, the retain/release function, and the lifecycle.
     */
    function createStore() {
      /** Immutable uSES snapshot; replaced only when a rendered value changed. */
      let snapshot = { records: Object.freeze({}), refreshMs: DEFAULT_REFRESH_MS, gitAvailable: true, pending: 0 };
      const listeners = new Set();
      /** session id -> { path, count }; the Workspace a mounted row reads for. */
      const retained = new Map();
      /** Timer of the next poll. */
      let timer = 0;
      /** Coalescing timer for the first rows of one render pass. */
      let kickoff = 0;
      /** A poll is in flight. */
      let running = false;
      /** A retain arrived while a poll was in flight. */
      let queued = false;
      /** Snapshot source handed to `hooks.gitBadge`. */
      const source = {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };

      /**
       * Publish one new snapshot.
       * @param next - the replacement snapshot.
       */
      function publish(next) {
        snapshot = next;
        for (const listener of [...listeners]) listener();
      }

      /**
       * Merge one poll's records into the snapshot.
       * @param entries - Session/record pairs from the Host.
       */
      function merge(entries) {
        let changed = false;
        const records = { ...snapshot.records };
        for (const [sessionId, record] of entries) {
          if (record === KEEP) continue;
          const previous = records[sessionId];
          if (sameRecord(previous, record)) continue;
          if (record === undefined) delete records[sessionId];
          else records[sessionId] = record;
          changed = true;
        }
        if (!changed) return;
        publish({ ...snapshot, records: Object.freeze(records) });
      }

      /** Stop polling; the next retain or focus starts it again. */
      function stop() {
        if (timer !== 0) {
          clearTimeout(timer);
          timer = 0;
        }
        if (kickoff !== 0) {
          clearTimeout(kickoff);
          kickoff = 0;
        }
      }

      /**
       * Ask for a poll soon. Rows mount one after another, several of them in
       * the same Workspace, so the first interest of a render pass is
       * coalesced into one read of every row that arrived with it.
       */
      function kickoffPoll() {
        if (kickoff !== 0) return;
        kickoff = setTimeout(() => {
          kickoff = 0;
          void poll();
        }, 80);
      }

      /** Arm the next poll: soon while rows are still unresolved, otherwise on the interval. */
      function schedule() {
        stop();
        if (retained.size === 0) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const delay = snapshot.pending > 0 ? PENDING_RETRY_MS : snapshot.refreshMs;
        timer = setTimeout(() => {
          timer = 0;
          void poll();
        }, delay);
      }

      /** Read every retained row's requirement state once. */
      async function poll() {
        if (running) {
          queued = true;
          return;
        }
        if (retained.size === 0) {
          stop();
          return;
        }
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          stop();
          return;
        }
        const targets = [...retained.entries()];
        running = true;
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
        const deadline = setTimeout(() => { controller?.abort(); }, REQUEST_TIMEOUT_MS);
        try {
          const query = targets
            .map(([sessionId, entry]) => `path=${encodeURIComponent(entry.path)}&session=${encodeURIComponent(sessionId)}`)
            .join('&');
          const response = await fetch(`${STATUS_PATH}?${query}`, {
            headers: { accept: 'application/json' },
            cache: 'no-store',
            signal: controller?.signal,
          });
          if (!response.ok) return;
          const payload = await response.json();
          if (payload === null || typeof payload !== 'object') return;
          const sessions = payload.sessions !== null && typeof payload.sessions === 'object' ? payload.sessions : {};
          const entries = targets.map(([sessionId]) => [sessionId, recordOf(sessions[sessionId])]);
          const pending = Array.isArray(payload.pending) ? payload.pending.length : 0;
          const gitAvailable = payload.gitAvailable !== false;
          const refreshMs = clampRefresh(payload.refreshMs);
          if (gitAvailable !== snapshot.gitAvailable || refreshMs !== snapshot.refreshMs || pending !== snapshot.pending) {
            publish({ ...snapshot, gitAvailable, refreshMs, pending });
          }
          merge(entries);
        } catch (_error) {
          // A refused, timed-out, or unreachable Host keeps the last known
          // values; the next poll retries without changing what a row shows.
        } finally {
          clearTimeout(deadline);
          running = false;
          schedule();
          if (queued) {
            queued = false;
            void poll();
          }
        }
      }

      /**
       * Keep one row badged while it is mounted.
       * @param sessionId - Session the row shows.
       * @param path - absolute Workspace directory that Session belongs to.
       * @returns the release function for that row.
       */
      function retain(sessionId, path) {
        if (typeof sessionId !== 'string' || sessionId === '' || typeof path !== 'string' || path === '') {
          return () => {};
        }
        const entry = retained.get(sessionId);
        if (entry === undefined) {
          retained.set(sessionId, { path, count: 1 });
          kickoffPoll();
        } else {
          entry.count += 1;
        }
        let released = false;
        return () => {
          if (released) return;
          released = true;
          const live = retained.get(sessionId);
          if (live === undefined) return;
          live.count -= 1;
          if (live.count <= 0) retained.delete(sessionId);
          if (retained.size === 0) stop();
        };
      }

      /**
       * Install the window listeners that refresh a stale or hidden list.
       * @returns the cleanup that removes every listener and stops the poll.
       */
      function start() {
        /** Refresh after a period of no polling (a hidden tab or a lost focus). */
        const refreshNow = () => {
          if (retained.size === 0) return;
          stop();
          void poll();
        };
        const onVisibility = () => {
          if (document.visibilityState === 'visible') refreshNow();
        };
        const onFocus = () => { refreshNow(); };
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
        if (typeof window !== 'undefined') window.addEventListener('focus', onFocus);
        return () => {
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
          if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
          stop();
          retained.clear();
          listeners.clear();
        };
      }

      return { source, retain, start };
    }

    /**
     * Resolve one Session's Workspace directory from the shared Workspace snapshot.
     * @param snapshot - the Workspace snapshot.
     * @param sessionId - the row's Session id.
     * @returns the absolute path, or undefined for a Session no Workspace accounts for.
     */
    function pathOfSession(snapshot, sessionId) {
      for (const workspace of snapshot.items) {
        if (workspace.sessionIds.includes(sessionId)) return workspace.path;
      }
      return undefined;
    }

    /**
     * Bind one row seat to its requirement's status: resolve the Workspace path,
     * keep the row badged while mounted, then select that row's record.
     * @param props - the seat's props.
     * @returns the record to draw, or undefined when there is nothing to say.
     */
    function useBadge(props) {
      const { sessionId, useWorkspaces, useGitBadge, retain } = props;
      const path = useWorkspaces(snapshot => pathOfSession(snapshot, sessionId));
      useEffect(() => (path === undefined ? undefined : retain(sessionId, path)), [sessionId, path, retain]);
      return useGitBadge(snapshot => snapshot.records[sessionId]);
    }

    /**
     * The hover card's sentence for one record.
     * @param record - the drawn record.
     * @param t - the seat's locale seat.
     * @returns the requirement, its state with counters, and its branch.
     */
    function lineOf(record, t) {
      const detail = record.state === 'dirty'
        ? t('hover.dirty', { n: record.changed })
        : record.state === 'ahead'
          ? t('hover.ahead', { n: record.ahead })
          : record.state === 'behind'
            ? t('hover.behind', { n: record.behind })
            : t('hover.clean');
      const parts = [];
      if (record.requirement !== undefined) parts.push(record.requirement);
      parts.push(detail);
      if (record.branch !== undefined) parts.push(t('hover.branch', { branch: record.branch }));
      return parts.join(' · ');
    }

    /**
     * Hover-card line: the requirement directory this conversation belongs to,
     * with the same state the tag shows.
     * @param props - the seat's props.
     * @returns the card's status line, or nothing while there is nothing to say.
     */
    function GitBadgeLine(props) {
      const { t } = props;
      const record = useBadge(props);
      if (record === undefined) return null;
      return h('div', { style: HOVER_STYLE, 'data-git-badge-line': record.state },
        h('span', { style: HOVER_TEXT_STYLE }, lineOf(record, t)));
    }

    /** The requirement number's tag: quiet, neutral, and the same shape as the state tag. */
    const REQUIREMENT_TAG_STYLE = {
      ...TAG_STYLE,
      padding: '0 5px',
      borderColor: 'var(--dsw-alias-border-l4)',
      color: 'var(--dsw-alias-label-secondary)',
      fontWeight: 500,
    };

    /**
     * The sidebar tags: the requirement number, then the state word.
     *
     * The row hides this strip while the row is hovered or has keyboard focus,
     * so no tooltip could ever be reached here: the hover card is the one place
     * that names the requirement directory and explains the state.
     * @param props - the seat's props.
     * @returns the tag, or nothing while there is nothing to say.
     */
    function GitBadge(props) {
      const { t } = props;
      const record = useBadge(props);
      if (record === undefined) return null;
      return h('span', {
        'data-git-badge-tags': '',
        style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      },
      record.requirement === undefined ? null : h('span', {
        'data-git-requirement': record.requirement,
        style: REQUIREMENT_TAG_STYLE,
      }, record.requirement),
      h('span', {
        'data-git-badge': record.state,
        style: {
          ...TAG_STYLE,
          color: BADGE_COLORS[record.state],
          borderColor: BADGE_BORDERS[record.state],
        },
      }, t(BADGE_KEYS[record.state])));
    }


    /**
     * Panel card geometry: a fixed card under the header, above the app.
     *
     * The surface is `bg-layer-1`, not `bg-overlay`: the overlay step is a mid
     * grey in dark mode (bluish-700) and is meant for small tooltips, where it
     * reads as a lit edge; a large card on it looks washed out, and muted text
     * (`label-tertiary`, bluish-400) then sits at nearly the same value as the
     * surface. Layer surfaces are near-black in dark mode and white in light.
     */
    const PANEL_STYLE = {
      position: 'fixed',
      top: 56,
      right: 20,
      width: 392,
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'min(70vh, 560px)',
      overflow: 'auto',
      zIndex: 60,
      boxSizing: 'border-box',
      padding: '14px 16px 12px',
      borderRadius: 'var(--dsw-radius-lg)',
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      boxShadow: '0 16px 40px rgba(0, 0, 0, 0.3)',
      fontSize: 13,
      lineHeight: '20px',
    };

    /** The header control that opens the panel. */
    const PANEL_BUTTON_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      height: 24,
      maxWidth: 210,
      padding: '0 8px',
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: 'var(--dsw-radius-sm)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary)',
      font: 'inherit',
      fontSize: 12,
      lineHeight: '16px',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    };

    /** Footer icon button: the same raised surface, without a text label. */
    const PANEL_ICON_BUTTON_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 28,
      height: 26,
      padding: 0,
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: 'var(--dsw-radius-sm)',
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-secondary)',
      cursor: 'pointer',
    };

    /**
     * Refresh glyph: a circular arrow drawn from two strokes.
     * @returns the icon.
     */
    function RefreshIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', { d: 'M13.2 8a5.2 5.2 0 1 1-1.9-4' }),
      h('path', { d: 'M13.2 2.4v3.4h-3.4' }));
    }

    /**
     * Rename glyph: a pencil outline.
     * @returns the icon.
     */
    function RenameIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', { d: 'M3.2 12.8l.7-2.9 6.6-6.6a1.6 1.6 0 0 1 2.2 2.2l-6.6 6.6z' }),
      h('path', { d: 'M9.6 4.4l2 2' }));
    }

    /** Muted second line inside one requirement block (secondary, not tertiary:
     *  tertiary is the timestamp rank and turns to sludge on a card surface). */
    const PANEL_MUTED_STYLE = { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 };

    /** The shared hover and focus affordances the inline styles cannot express. */
    const PANEL_RULES = [
      '.gb-panel-action:not(:disabled):hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.gb-panel-action:disabled { opacity: 0.55; cursor: default; }',
      '.gb-panel-toggle:hover { background: var(--dsw-alias-bg-layer-2); }',
      '.gb-panel-toggle[aria-expanded="true"] { background: var(--dsw-alias-bg-layer-2); }',
      '.gb-panel-close { border: none; background: transparent; color: var(--dsw-alias-label-secondary); }',
      '.gb-panel-close:hover { color: var(--dsw-alias-label-primary); }',
      '.gb-panel-link { text-decoration: none; }',
      '.gb-panel-link:hover { text-decoration: underline; }',
      '.gb-panel-toggle:focus-visible, .gb-panel-action:focus-visible, .gb-panel-close:focus-visible {',
      '  outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }',
    ].join('\n');

    /**
     * The panel's own stylesheet, mounted with its components so unmounting
     * removes every rule it added.
     * @returns the style element.
     */
    function PanelStyles() {
      return h('style', { 'data-req-panel-styles': '' }, PANEL_RULES);
    }

    /**
     * One requirement panel's state: whether it is open for a row, the work
     * items it shows, and the rename in flight.
     * @param sessions - the Client sessions service, used for the one-click rename.
     * @returns the snapshot source and the actions the seats call.
     */
    function createPanel(sessions) {
      let state = {
        open: false,
        sessionId: undefined,
        path: undefined,
        phase: 'idle',
        items: [],
        others: [],
        pending: false,
        loading: false,
        note: undefined,
        error: undefined,
      };
      const listeners = new Set();
      /** Latest request wins: an answer for a previous Session is dropped. */
      let generation = 0;
      const source = {
        getSnapshot: () => state,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };

      /**
       * Publish one patch of panel state.
       * @param patch - the fields to replace.
       */
      function set(patch) {
        state = { ...state, ...patch };
        for (const listener of [...listeners]) listener();
      }

      /**
       * Normalize one Host item for rendering.
       * @param item - Host item.
       * @returns the fields the panel reads.
       */
      function normalize(item) {
        const workItem = item?.workItem !== null && typeof item.workItem === 'object' ? item.workItem : {};
        const git = item?.git !== null && typeof item.git === 'object' ? item.git : {};
        return {
          requirement: typeof item?.requirement === 'string' ? item.requirement : '',
          workItem: {
            state: typeof workItem.state === 'string' ? workItem.state : 'failed',
            title: typeof workItem.title === 'string' ? workItem.title : '',
            status: typeof workItem.status === 'string' ? workItem.status : '',
            assignee: typeof workItem.assignee === 'string' ? workItem.assignee : '',
            type: typeof workItem.type === 'string' ? workItem.type : '',
            space: typeof workItem.space === 'string' ? workItem.space : '',
            url: typeof workItem.url === 'string' ? workItem.url : '',
            repos: Array.isArray(workItem.repos) ? workItem.repos.filter(repo => repo && typeof repo.url === 'string' && typeof repo.label === 'string') : [],
          },
          git: {
            state: typeof git.state === 'string' ? git.state : 'none',
            branch: typeof git.branch === 'string' ? git.branch : undefined,
            changed: Number.isFinite(git.changed) ? git.changed : 0,
            ahead: Number.isFinite(git.ahead) ? git.ahead : 0,
            behind: Number.isFinite(git.behind) ? git.behind : 0,
          },
        };
      }

      /**
       * Read the panel's data from the Host.
       * @param refresh - ask the Host to bypass its own caches.
       */
      async function load(refresh) {
        const { sessionId, path } = state;
        if (sessionId === undefined || path === undefined) return;
        generation += 1;
        const mine = generation;
        set({ loading: true, phase: 'loading', note: undefined, error: undefined });
        try {
          const query = `session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}${refresh ? '&refresh=1' : ''}`;
          const response = await fetch(`${WORK_ITEM_PATH}?${query}`, {
            headers: { accept: 'application/json' },
            cache: 'no-store',
          });
          if (mine !== generation) return;
          if (!response.ok) {
            set({ loading: false, phase: 'error', error: `HTTP ${response.status}` });
            return;
          }
          const payload = await response.json();
          if (mine !== generation) return;
          const items = Array.isArray(payload?.items) ? payload.items.map(normalize) : [];
          const others = Array.isArray(payload?.others) ? payload.others.filter(id => typeof id === 'string') : [];
          set({
            loading: false,
            phase: 'ready',
            items,
            others,
            pending: payload?.pending === true,
            error: undefined,
          });
        } catch (error) {
          if (mine !== generation) return;
          set({ loading: false, phase: 'error', error: error instanceof Error ? error.message : String(error) });
        }
      }

      /**
       * Open the panel for one row, or close it when that row is already open.
       * @param sessionId - Session the row shows.
       * @param path - absolute Workspace directory of that Session.
       */
      function toggle(sessionId, path) {
        if (state.open && state.sessionId === sessionId) {
          set({ open: false });
          return;
        }
        set({ open: true, sessionId, path, phase: 'idle', items: [], others: [], pending: false, note: undefined, error: undefined });
        void load(false);
      }

      /** Close the panel without dropping what it read. */
      function close() {
        set({ open: false });
      }

      /**
       * Close the panel only while it belongs to one Session.
       * @param sessionId - the Session whose control is going away.
       */
      function closeFor(sessionId) {
        if (state.open && state.sessionId === sessionId) set({ open: false });
      }

      /** Re-read Yunxiao and the working trees. */
      function refresh() {
        void load(true);
      }

      /**
       * Rename the panel's Session to the work item subject, without its
       * bracketed annotations and without the requirement number.
       */
      async function rename() {
        const sessionId = state.sessionId;
        const item = state.items[0];
        if (sessionId === undefined || item === undefined) return;
        let current = '';
        try {
          const summary = sessions.list.getSnapshot().byId[sessionId];
          current = summary?.title ?? summary?.displayTitle ?? '';
        } catch {
          // A list that cannot be read leaves the work-item title as the source.
        }
        const title = renameTitle(item.workItem.title, current);
        if (title === '' || title === current) {
          set({ note: 'unchanged' });
          return;
        }
        set({ note: undefined, error: undefined });
        try {
          const result = await sessions.using(
            sessionId,
            { source: 'workspaceOperation' },
            reference => reference.binding.session.rename(title),
          );
          if (!result.ok) throw new Error(result.error.message);
          set({ note: 'renamed' });
        } catch (error) {
          set({ note: 'renameFailed', error: error instanceof Error ? error.message : String(error) });
        }
      }

      return { source, toggle, close, closeFor, refresh, rename };
    }

    /**
     * Header control: names the requirement this conversation works on and
     * toggles the panel.
     * @param props - the header seat's props.
     * @returns the control, or nothing while the Session names no requirement.
     */
    function RequirementButton(props) {
      const { t, sessionId, useWorkspaces, useGitBadge, retain, usePanel, panel } = props;
      const path = useWorkspaces(snapshot => pathOfSession(snapshot, sessionId));
      useEffect(() => (path === undefined ? undefined : retain(sessionId, path)), [sessionId, path, retain]);
      const record = useGitBadge(snapshot => snapshot.records[sessionId]);
      const open = usePanel(snapshot => snapshot.open && snapshot.sessionId === sessionId);
      // The control unmounts when the conversation changes; its card must not
      // stay over the next conversation.
      useEffect(() => () => { panel.closeFor(sessionId); }, [panel, sessionId]);
      if (path === undefined) return null;
      const label = record?.requirement ?? t('panel.button');
      return h(React.Fragment, null, h(PanelStyles), h('button', {
        type: 'button',
        'data-req-panel-toggle': '',
        'aria-expanded': open ? 'true' : 'false',
        className: 'gb-panel-toggle',
        title: record?.requirement === undefined ? t('panel.title') : `${record.requirement} · ${t('panel.title')}`,
        style: PANEL_BUTTON_STYLE,
        onClick: (event) => {
          // The header's own handlers must not also treat this as navigation.
          event.stopPropagation();
          panel.toggle(sessionId, path);
        },
      }, h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, label),
      h('span', { 'aria-hidden': true, style: { fontSize: 9, opacity: 0.7 } }, open ? '▲' : '▼')));
    }

    /**
     * A tag: a small outlined capsule, the same shape the sidebar uses for its
     * state word, optionally a link to the work item.
     * @param props - the tag text, its url, and the state that tints its outline.
     * @returns the tag.
     */
    function Tag({ url, state, children }) {
      const style = {
        display: 'inline-flex',
        alignItems: 'center',
        height: 20,
        padding: '0 8px',
        border: '1px solid var(--dsw-alias-border-l4)',
        borderRadius: 10,
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        lineHeight: '18px',
        fontWeight: 500,
        whiteSpace: 'nowrap',
        textDecoration: 'none',
      };
      // `state` stays part of the contract so a tag can be tinted later; today
      // the state word below the title already carries the colour.
      void state;
      if (typeof url !== 'string' || url === '') return h('span', { style }, children);
      return h('a', {
        href: url,
        target: '_blank',
        rel: 'noreferrer',
        className: 'gb-panel-link',
        style,
      }, children);
    }

    /**
     * One requirement block: the work item, its repository links, and the
     * directory's git state. The actions live in the panel footer.
     * @param props - the item and the locale seat.
     * @returns the block.
     */
    function RequirementBlock({ item, t }) {
      const { requirement, workItem, git } = item;
      const gitKey = BADGE_KEYS[git.state];
      const rows = [];
      if (workItem.state === 'ok') {
        if (workItem.status !== '') {
          rows.push(h('span', {
            key: 'status',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              height: 18,
              padding: '0 7px',
              borderRadius: 9,
              border: '1px solid var(--dsw-alias-border-l4)',
              color: 'var(--dsw-alias-label-secondary)',
              fontSize: 11,
              lineHeight: '16px',
            },
          }, workItem.status));
        }
        if (workItem.assignee !== '') {
          rows.push(h('span', { key: 'owner', style: PANEL_MUTED_STYLE }, t('panel.assignee', { name: workItem.assignee })));
        }
      }
      return h('div', {
        'data-req-item': requirement,
        style: { padding: '10px 0', borderTop: '1px solid var(--dsw-alias-border-l1)' },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h(Tag, { url: workItem.url, state: git.state }, requirement),
        rows),
      workItem.title === ''
        ? null
        : h('div', { style: { marginTop: 2, overflowWrap: 'anywhere' } }, workItem.title),
      workItem.repos.length === 0 ? null : h('div', { style: { marginTop: 6, ...PANEL_MUTED_STYLE } },
        `${t('panel.repo')}: `,
        workItem.repos.map((repo, index) => h('span', { key: repo.url },
          index === 0 ? null : ' · ',
          h('a', {
            href: repo.url,
            target: '_blank',
            rel: 'noreferrer',
            className: 'gb-panel-link',
            style: { color: 'var(--dsw-alias-state-business-primary)' },
          }, repo.label)))),
      gitKey === undefined ? null : h('div', { style: { marginTop: 6, display: 'flex', gap: 8, alignItems: 'center' } },
        h('span', { style: { ...PANEL_MUTED_STYLE, color: panelStateColor(git.state) } }, t(gitKey)),
        h('span', { style: PANEL_MUTED_STYLE }, gitLine(git, t))));
    }

    /**
     * The state word's colour on a card surface: the quiet state keeps the
     * secondary label rank there, because the tertiary rank is tuned for the
     * sidebar's timestamp and reads as mud on a raised surface.
     * @param state - git state.
     * @returns the CSS colour.
     */
    function panelStateColor(state) {
      if (state === 'dirty') return 'var(--dsw-alias-state-warn-primary)';
      if (state === 'ahead' || state === 'behind') return 'var(--dsw-alias-state-business-primary)';
      return 'var(--dsw-alias-label-secondary)';
    }

    /**
     * The counter line next to one git state.
     * @param git - the directory state.
     * @param t - the locale seat.
     * @returns the counters, or an empty string when there are none.
     */
    function gitLine(git, t) {
      if (git.state === 'dirty') return t('hover.dirty', { n: git.changed });
      if (git.state === 'ahead') return t('hover.ahead', { n: git.ahead });
      if (git.state === 'behind') return t('hover.behind', { n: git.behind });
      if (git.branch !== undefined) return t('hover.branch', { branch: git.branch });
      return '';
    }

    /**
     * The portaled card itself: one block per requirement, a refresh action,
     * and the panel's own close affordances.
     * @param props - the panel snapshot source and its actions.
     * @returns the card, or nothing while the panel is closed.
     */
    function RequirementPanel(props) {
      const { usePanel, panel, t } = props;
      const state = usePanel(snapshot => snapshot);
      const card = React.useRef(null);
      const open = state.open;

      // Escape and an outside press both close the card, like the host's own menus.
      useEffect(() => {
        if (!open) return undefined;
        const onKeyDown = (event) => { if (event.key === 'Escape') panel.close(); };
        const onPointerDown = (event) => {
          const element = card.current;
          if (element !== null && element.contains(event.target)) return;
          const toggle = event.target instanceof Element ? event.target.closest('[data-req-panel-toggle]') : null;
          if (toggle !== null) return;
          panel.close();
        };
        document.addEventListener('keydown', onKeyDown);
        // Capture: the app's own handlers must not swallow the press first.
        document.addEventListener('pointerdown', onPointerDown, true);
        return () => {
          document.removeEventListener('keydown', onKeyDown);
          document.removeEventListener('pointerdown', onPointerDown, true);
        };
      }, [open, panel]);

      if (!open) return null;
      const first = state.items[0];
      const yunxiao = first === undefined ? undefined : first.workItem;
      const hint = yunxiao === undefined
        ? null
        : yunxiao.state === 'unconfigured' ? t('panel.unconfigured')
          : yunxiao.state === 'unauthorized' ? t('panel.unauthorized')
            : yunxiao.state === 'failed' ? t('panel.failed') : null;
      return h(React.Fragment, null, h(PanelStyles), h('div', {
        ref: card,
        role: 'dialog',
        'aria-label': t('panel.title'),
        'data-req-panel': '',
        style: PANEL_STYLE,
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('div', { style: { flex: 1, minWidth: 0, fontWeight: 600 } }, t('panel.title')),
        h('button', {
          type: 'button',
          'aria-label': t('panel.close'),
          className: 'gb-panel-close',
          onClick: () => { panel.close(); },
          style: { width: 26, height: 26, padding: 0, fontSize: 16, lineHeight: '20px', cursor: 'pointer', borderRadius: 'var(--dsw-radius-sm)' },
        }, '×')),
      hint === null ? null : h('p', { style: { margin: '8px 0 0', color: 'var(--dsw-alias-state-warn-primary)' } }, hint),
      state.error !== undefined && state.phase === 'error'
        ? h('p', { style: { margin: '8px 0 0', color: 'var(--dsw-alias-state-error-primary)' } }, state.error)
        : null,
      state.note === 'renamed' ? h('p', { style: { margin: '8px 0 0', ...PANEL_MUTED_STYLE } }, t('panel.renamed')) : null,
      state.note === 'unchanged' ? h('p', { style: { margin: '8px 0 0', ...PANEL_MUTED_STYLE } }, t('panel.unchanged')) : null,
      state.note === 'renameFailed'
        ? h('p', { style: { margin: '8px 0 0', color: 'var(--dsw-alias-state-error-primary)' } }, t('panel.renameFailed', { message: state.error ?? '' }))
        : null,
      state.items.length === 0
        ? h('p', { style: { margin: '10px 0 0', ...PANEL_MUTED_STYLE } },
          state.phase === 'loading' ? t('panel.loading') : state.pending ? t('panel.pending') : t('panel.empty'))
        : state.items.map(item => h(RequirementBlock, { key: item.requirement, item, t })),
      state.others.length === 0 ? null : h('p', { style: { margin: '10px 0 0', ...PANEL_MUTED_STYLE } },
        t('panel.others', { list: state.others.join('、') })),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 12 } },
        first === undefined ? null : h('button', {
          type: 'button',
          className: 'gb-panel-action',
          style: PANEL_ICON_BUTTON_STYLE,
          title: t('panel.rename'),
          'aria-label': t('panel.rename'),
          onClick: () => { void panel.rename(); },
        }, h(RenameIcon)),
        h('button', {
          type: 'button',
          className: 'gb-panel-action',
          style: PANEL_ICON_BUTTON_STYLE,
          title: t('panel.refresh'),
          'aria-label': t('panel.refresh'),
          disabled: state.loading,
          onClick: () => { panel.refresh(); },
        }, state.loading ? h('span', { style: { fontSize: 11 } }, '…') : h(RefreshIcon)),
        h('span', { style: { ...PANEL_MUTED_STYLE, marginLeft: 'auto' } },
          state.loading ? '' : first === undefined ? '' : t('panel.updated', { time: new Date().toLocaleTimeString() })))));
    }

    return {
      inject: ['slots', 'locale', 'sessions'],
      apply(ctx) {
        const store = createStore();
        const panel = createPanel(ctx.sessions);
        ctx.effect(() => ctx.locale.register(NS, TEXT), 'requirement-panel: dictionaries');
        ctx.effect(() => store.start(), 'requirement-panel: status polling');
        // One injected share for both seats: the store's selector Hook and the
        // retain/release pair the row's lifetime drives.
        const injectFace = () => ({
          hooks: { gitBadge: store.source },
          retain: store.retain,
        });
        ctx.effect(() => ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
          name: 'sidebar.session.row.trailing',
          id: 'requirement-panel',
          order: 5,
          locale: NS,
          inject: injectFace,
        }, GitBadge)), 'requirement-panel: row tag');
        ctx.effect(() => ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
          name: 'sidebar.session.row.hover',
          id: 'requirement-panel',
          order: 5,
          locale: NS,
          inject: injectFace,
        }, GitBadgeLine)), 'requirement-panel: hover line');
        // The header control shares the badge store (to name the requirement)
        // and the panel store (to open it); the card itself lives in the
        // frame-wide overlay, because the header clips its own overflow.
        ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'requirement-panel',
          order: 20,
          locale: NS,
          inject: () => ({
            hooks: { gitBadge: store.source, panel: panel.source },
            retain: store.retain,
            panel: { toggle: panel.toggle, closeFor: panel.closeFor },
          }),
        }, RequirementButton)), 'requirement-panel: header control');
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'requirement-panel',
          order: 40,
          locale: NS,
          inject: () => ({
            hooks: { panel: panel.source },
            panel: { close: panel.close, refresh: panel.refresh, rename: panel.rename },
          }),
        }, RequirementPanel)), 'requirement-panel: requirement panel');
      },
    };
  },
});
