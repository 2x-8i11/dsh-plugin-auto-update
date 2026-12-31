'use strict';
// Client half of @aaayeaaa-p1ws/dsh-plugin-auto-update:
//   1) shell.overlay 弹窗 —— 每天第一次打开 DSH 时报告这次更新装了什么/哪里失败，
//      失败原因是「插件正在使用中」时给一键「关闭 → 更新 → 重启 DSH」。
//   2) settings.section 设置页 —— 检查时机（打开时 / 每天定时 / 每 N 小时）、
//      自动检查与自动安装开关、更新日志、立即检查。
// 所有数据都来自 Host 的 /dsh-auto-update/*（见 index.js 的路由表）。
window.__ModuleLoader__.load({
  id: '@aaayeaaa-p1ws/dsh-plugin-auto-update',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const API = '/dsh-auto-update';

    async function api(path, init) {
      const res = await fetch(API + path, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: init && init.body ? { 'content-type': 'application/json' } : undefined,
        ...init,
      });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (!res.ok) {
        const message = (body && body.error) || `HTTP ${res.status}`;
        const err = new Error(message);
        err.status = res.status;
        throw err;
      }
      return body;
    }

    const fmtTime = (iso) => {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    const S = {
      backdrop: {
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1200,
        padding: 24,
      },
      card: {
        width: 'min(560px, 100%)',
        maxHeight: '80vh',
        overflow: 'auto',
        background: 'var(--dsw-alias-bg-layer-2, #1f2329)',
        color: 'var(--dsw-alias-label-primary, #e6e8eb)',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.12))',
        borderRadius: 12,
        padding: '18px 20px',
        boxShadow: '0 18px 48px rgba(0, 0, 0, 0.35)',
        fontSize: 13,
        lineHeight: 1.6,
      },
      title: { fontSize: 15, fontWeight: 600, marginBottom: 4 },
      sub: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #9aa4b6)', marginBottom: 12 },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      ok: { color: 'var(--dsw-alias-state-success-primary, #3fb950)' },
      bad: { color: 'var(--dsw-alias-state-error-primary, #f85149)' },
      warn: { color: 'var(--dsw-alias-state-warn-primary, #d29922)' },
      list: { margin: '6px 0 12px', padding: 0, listStyle: 'none' },
      item: { padding: '4px 0', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.08))' },
      // 按钮统一走「显式前景色 + 可见背景」，不要用 color: inherit / transparent：
      // 设置页/弹窗里按钮继承到的前景色在深色主题下会和背景糊成一片。
      btn: {
        appearance: 'none',
        WebkitAppearance: 'none',
        border: '1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.28))',
        background: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.12))',
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        borderRadius: 8,
        padding: '6px 14px',
        fontSize: 13,
        fontFamily: 'inherit',
        lineHeight: 1.45,
        fontWeight: 500,
        textShadow: 'none',
        cursor: 'pointer',
        opacity: 1,
      },
      primary: {
        appearance: 'none',
        WebkitAppearance: 'none',
        border: '1px solid var(--dsw-alias-brand-primary, #4c8dff)',
        background: 'var(--dsw-alias-brand-primary, #4c8dff)',
        color: 'var(--dsw-alias-bg-base, #0f1115)',
        borderRadius: 8,
        padding: '6px 14px',
        fontSize: 13,
        fontFamily: 'inherit',
        lineHeight: 1.45,
        fontWeight: 600,
        textShadow: 'none',
        cursor: 'pointer',
        opacity: 1,
      },
      section: { marginBottom: 18 },
      h3: { fontSize: 13, fontWeight: 600, margin: '0 0 6px' },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #9aa4b6)', marginBottom: 8 },
      field: { display: 'flex', alignItems: 'center', gap: 10, margin: '6px 0', flexWrap: 'wrap' },
      input: {
        background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.06))',
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.22))',
        borderRadius: 6,
        padding: '4px 8px',
        fontSize: 13,
        fontFamily: 'inherit',
      },
      log: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11.5,
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.06))',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.1))',
        borderRadius: 8,
        padding: '8px 10px',
        maxHeight: 260,
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
      },
    };

    const describeFailure = (item) => {
      const reason = item.reason || item.message || item.code || '未知原因';
      return item.inUse ? `插件正在使用中 —— ${reason}` : String(reason);
    };

    // ------------------------------------------------------------------ 弹窗
    function UpdatePopup() {
      const [data, setData] = useState(null);
      const [error, setError] = useState(null);
      const [busy, setBusy] = useState(false);
      const [fix, setFix] = useState(null);
      const [hidden, setHidden] = useState(false);
      const pollRef = useRef(null);

      const load = useCallback(async () => {
        try {
          const payload = await api('/status');
          setData(payload);
          if (payload && payload.fix) setFix(payload.fix);
          setError(null);
          return payload;
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
          return null;
        }
      }, []);

      useEffect(() => {
        void load();
        // 开机那轮检查在宿主启动约 12 秒后才跑，所以这里轮询得勤一点，装完就能弹出来。
        const timer = setInterval(() => {
          if (document.visibilityState === 'visible') void load();
        }, 20 * 1000);
        return () => clearInterval(timer);
      }, [load]);

      useEffect(() => () => {
        if (pollRef.current) clearInterval(pollRef.current);
      }, []);

      const ack = useCallback(async () => {
        setHidden(true);
        try {
          await api('/popup/ack', { method: 'POST', body: '{}' });
        } catch {
          /* 记录失败不影响关闭 */
        }
      }, []);

      const startFix = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
          await api('/fix', { method: 'POST', body: '{}' });
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
        }
        // 修复过程在 Host 侧跑（关插件 → 更新 → 重启），这边只负责把步骤刷出来。
        const started = Date.now();
        if (pollRef.current) clearInterval(pollRef.current);
        pollRef.current = setInterval(async () => {
          const payload = await load();
          const job = payload && payload.fix;
          if ((job && job.done) || (job && job.error) || Date.now() - started > 5 * 60 * 1000) {
            clearInterval(pollRef.current);
            pollRef.current = null;
            setBusy(false);
          }
        }, 1500);
      }, [load]);

      if (hidden) return null;
      const popup = data && data.popup;
      if (!popup || popup.show !== true) return null;

      const result = popup.result || {};
      const applied = Array.isArray(result.applied) ? result.applied : [];
      const failed = Array.isArray(result.failed) ? result.failed : [];
      const deferred = Array.isArray(result.deferred) ? result.deferred : [];
      const blocked = failed.filter((item) => item && item.inUse === true);
      const steps = (fix && Array.isArray(fix.steps) ? fix.steps : []).filter(Boolean);

      return h('div', { style: S.backdrop, role: 'dialog', 'aria-modal': 'true' },
        h('div', { style: S.card },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('div', { style: S.title }, '插件自动更新'),
            h('button', { style: S.btn, onClick: () => void ack() }, '×'),
          ),
          h('div', { style: S.sub }, `${fmtTime(popup.at) || ''} 检查了 ${result.checked || 0} 个插件，${applied.length} 个已更新`),

          applied.length
            ? h('div', null,
                h('div', { style: { ...S.h3, ...S.ok } }, `已更新 ${applied.length} 个`),
                h('ul', { style: S.list }, applied.map((item, index) =>
                  h('li', { key: `${item.name}-${index}`, style: S.item },
                    h('span', null, item.name),
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary, #9aa4b6)' } },
                      `  ${item.from || '旧版本'} → ${item.to || '新版本'}`),
                  ),
                )),
              )
            : null,

          failed.length
            ? h('div', null,
                h('div', { style: { ...S.h3, ...S.bad } }, `更新失败 ${failed.length} 个`),
                h('ul', { style: S.list }, failed.map((item, index) =>
                  h('li', { key: `${item.name}-${index}`, style: S.item },
                    h('span', null, item.name),
                    h('span', { style: item.inUse ? S.warn : S.bad }, `  ${describeFailure(item)}`),
                  ),
                )),
              )
            : null,

          deferred.length
            ? h('div', { style: { ...S.hint, marginTop: 4 } },
                `延后重试：${deferred.map((item) => item.name).filter(Boolean).join('、')}（市场正忙或 agent 在跑）`)
            : null,

          steps.length
            ? h('div', { style: { marginTop: 10 } },
                h('div', { style: S.h3 }, '正在处理'),
                h('ul', { style: S.list }, steps.map((step, index) =>
                  h('li', { key: index, style: S.item },
                    step.name
                      ? `${step.name}：${step.step === 'disable' ? (step.ok === false ? '关闭失败' : '已关闭') : step.step}`
                      : step.step === 'update'
                        ? `重新更新：装上 ${(step.applied || []).length} 个，失败 ${(step.failed || []).length} 个`
                        : step.step === 'restart'
                          ? step.ok === false
                            ? `未重启：${step.reason || '没有需要重启的变化'}`
                            : '已安排重启 DeepSeek Harness'
                          : String(step.step || ''),
                  ),
                )),
              )
            : null,

          error ? h('div', { style: { ...S.bad, marginTop: 8 } }, error) : null,
          fix && fix.error ? h('div', { style: { ...S.bad, marginTop: 8 } }, fix.error) : null,

          h('div', { style: { ...S.row, justifyContent: 'flex-end', marginTop: 14 } },
            blocked.length && !busy
              ? h('button', { style: S.primary, onClick: () => void startFix() },
                  '关闭插件并更新，然后重启 DSH')
              : null,
            busy ? h('span', { style: S.hint }, '处理中…') : null,
            h('button', { style: S.btn, onClick: () => void ack(), disabled: busy }, '稍后'),
          ),
        ),
      );
    }

    // ------------------------------------------------------------------ 设置页
    // 版式照 DSH 原生设置页：卡片 + 行（左边标签/说明，右边控件），行间一条细分隔线。
    const T = {
      card: {
        background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.04))',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.1))',
        borderRadius: 10,
        padding: '0 16px',
        margin: '0 0 14px',
      },
      cardTitle: {
        fontSize: 14,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        margin: '14px 0 2px',
        lineHeight: 1.5,
      },
      cardHint: {
        fontSize: 12.5,
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
        margin: '0 0 12px',
        lineHeight: 1.6,
      },
      row: {
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 16,
        padding: '13px 0',
        borderTop: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.08))',
      },
      label: {
        fontSize: 13.5,
        fontWeight: 500,
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        lineHeight: 1.5,
      },
      hint: {
        fontSize: 12.5,
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
        marginTop: 3,
        lineHeight: 1.55,
      },
      control: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' },
      select: {
        appearance: 'none',
        WebkitAppearance: 'none',
        minWidth: 128,
        maxWidth: '100%',
        padding: '7px 30px 7px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.16))',
        background:
          'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.08)) url("data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'10\' height=\'6\'><path d=\'M1 1l4 4 4-4\' fill=\'none\' stroke=\'%238b93a1\' stroke-width=\'1.5\'/></svg>") no-repeat right 11px center',
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        fontSize: 13,
        fontFamily: 'inherit',
        lineHeight: 1.45,
        cursor: 'pointer',
      },
      input: {
        width: 96,
        padding: '7px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.16))',
        background: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.08))',
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        fontSize: 13,
        fontFamily: 'inherit',
        lineHeight: 1.45,
        textAlign: 'center',
      },
      unit: { fontSize: 13, color: 'var(--dsw-alias-label-secondary, #9aa4b6)' },
      linkBtn: {
        background: 'none',
        border: 'none',
        padding: 0,
        color: 'var(--dsw-alias-brand-primary, #4c8dff)',
        fontSize: 13,
        fontFamily: 'inherit',
        cursor: 'pointer',
      },
      log: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 12,
        lineHeight: 1.65,
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        background: 'var(--dsw-alias-bg-base, rgba(0,0,0,0.2))',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.08))',
        borderRadius: 8,
        padding: '10px 12px',
        margin: '0 0 14px',
        maxHeight: 280,
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
      },
      notice: {
        fontSize: 12.5,
        lineHeight: 1.55,
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
        background: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.06))',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.1))',
        borderRadius: 8,
        padding: '8px 10px',
        margin: '0 0 12px',
      },
      warnNotice: {
        fontSize: 12.5,
        lineHeight: 1.55,
        color: 'var(--dsw-alias-state-warn-primary, #d29922)',
        background: 'var(--dsw-alias-bg-layer-2, rgba(210,153,34,0.1))',
        border: '1px solid var(--dsw-alias-state-warn-primary, rgba(210,153,34,0.4))',
        borderRadius: 8,
        padding: '8px 10px',
        margin: '0 0 12px',
      },
      errorNotice: {
        fontSize: 12.5,
        lineHeight: 1.55,
        color: 'var(--dsw-alias-state-error-primary, #f85149)',
        background: 'var(--dsw-alias-bg-layer-2, rgba(248,81,73,0.1))',
        border: '1px solid var(--dsw-alias-state-error-primary, rgba(248,81,73,0.4))',
        borderRadius: 8,
        padding: '8px 10px',
        margin: '0 0 12px',
      },
      btnDisabled: {
        opacity: 0.5,
        cursor: 'not-allowed',
      },
      previewWrap: {
        borderTop: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.08))',
        padding: '13px 0 14px',
      },
      previewHeader: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
      },
      previewSummary: {
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        marginTop: 6,
        lineHeight: 1.55,
      },
      previewToggle: {
        background: 'none',
        border: 'none',
        padding: '4px 0',
        marginTop: 4,
        color: 'var(--dsw-alias-brand-primary, #4c8dff)',
        fontSize: 12.5,
        fontFamily: 'inherit',
        cursor: 'pointer',
      },
      previewList: {
        marginTop: 8,
        maxHeight: 280,
        overflowY: 'auto',
        background: 'var(--dsw-alias-bg-base, rgba(0,0,0,0.16))',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.08))',
        borderRadius: 8,
        padding: '8px 10px',
      },
      previewGroupTitle: {
        fontSize: 12,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
        margin: '6px 0 4px',
      },
      previewItem: {
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
        padding: '6px 0',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.06))',
        fontSize: 12.5,
        lineHeight: 1.5,
      },
      previewItemMain: {
        minWidth: 0,
        flex: '1 1 200px',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      },
      previewItemName: {
        fontSize: 11.5,
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      },
      previewItemReason: {
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
        textAlign: 'right',
        flexShrink: 0,
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      },
      dialogCard: {
        width: 'min(640px, 100%)',
        maxWidth: '100%',
        maxHeight: '80vh',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        background: 'var(--dsw-alias-bg-layer-2, #1f2329)',
        color: 'var(--dsw-alias-label-primary, #e6e8eb)',
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.12))',
        borderRadius: 12,
        boxShadow: '0 18px 48px rgba(0, 0, 0, 0.35)',
        fontSize: 13,
        lineHeight: 1.6,
      },
      dialogHeader: {
        flexShrink: 0,
        padding: '16px 20px 10px',
      },
      dialogTitleRow: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
      },
      dialogControls: {
        flexShrink: 0,
        padding: '0 20px 12px',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.1))',
      },
      dialogSearchRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        flexWrap: 'wrap',
      },
      dialogSearchInput: {
        flex: '1 1 220px',
        minWidth: 0,
        padding: '7px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.18))',
        background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.06))',
        color: 'var(--dsw-alias-label-primary, #e8eaed)',
        fontSize: 13,
        fontFamily: 'inherit',
        lineHeight: 1.45,
      },
      dialogToolbar: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        flexWrap: 'wrap',
        marginTop: 10,
      },
      dialogBody: {
        flex: '1 1 auto',
        minHeight: 0,
        overflowY: 'auto',
        padding: '8px 20px 12px',
      },
      dialogItem: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        padding: '9px 6px',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.06))',
        cursor: 'pointer',
        borderRadius: 6,
      },
      dialogItemDisabled: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        padding: '9px 6px',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.06))',
        cursor: 'not-allowed',
        opacity: 0.68,
        borderRadius: 6,
      },
      dialogItemMain: {
        flex: '1 1 220px',
        minWidth: 0,
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      },
      dialogItemMeta: {
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        flexWrap: 'wrap',
        marginLeft: 'auto',
        flexShrink: 0,
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
      },
      dialogBadge: {
        fontSize: 11.5,
        padding: '2px 7px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.16))',
        background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.06))',
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
        whiteSpace: 'nowrap',
      },
      dialogConflictBadge: {
        fontSize: 11.5,
        padding: '2px 7px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-state-warn-primary, rgba(210,153,34,0.4))',
        background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.06))',
        color: 'var(--dsw-alias-state-warn-primary, #d29922)',
        whiteSpace: 'nowrap',
      },
      dialogGroupHeader: {
        fontSize: 12,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary, #9aa4b6)',
        margin: '14px 0 6px',
        paddingTop: 10,
        borderTop: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.1))',
      },
      dialogRetainedRow: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        flexWrap: 'wrap',
        padding: '8px 4px',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.06))',
      },
      dialogFooter: {
        flexShrink: 0,
        padding: '12px 20px 16px',
        borderTop: '1px solid var(--dsw-alias-border-l1, rgba(255,255,255,0.1))',
      },
      dialogFooterActions: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-end',
        gap: 8,
        flexWrap: 'wrap',
      },
      dialogSmallBtn: {
        ...S.btn,
        padding: '4px 10px',
        fontSize: 12,
      },
    };

    const SCOPE_MODE_OPTIONS = [
      { value: 'all', label: '全部插件' },
      { value: 'enabled', label: '跟随 DSH 启用状态' },
      { value: 'allowlist', label: '仅更新白名单插件' },
      { value: 'blocklist', label: '排除黑名单插件' },
    ];
    const SCOPE_MODES = new Set(SCOPE_MODE_OPTIONS.map((item) => item.value));

    const hasValidUpdateScope = (scope) =>
      Boolean(
        scope &&
          typeof scope === 'object' &&
          !Array.isArray(scope) &&
          typeof scope.mode === 'string' &&
          SCOPE_MODES.has(scope.mode) &&
          typeof scope.includeEnabled === 'boolean' &&
          typeof scope.excludeEnabled === 'boolean' &&
          Array.isArray(scope.include) &&
          Array.isArray(scope.exclude),
      );

    const cloneUpdateScope = (scope) => ({
      mode: scope.mode,
      includeEnabled: scope.includeEnabled === true,
      excludeEnabled: scope.excludeEnabled === true,
      include: [...scope.include],
      exclude: [...scope.exclude],
    });

    const serializeUpdateScope = (scope) => JSON.stringify(cloneUpdateScope(scope));

    const getScopeSwitchState = (scope) => {
      if (scope.mode === 'all') {
        return { includeChecked: false, includeLocked: true, excludeChecked: false, excludeLocked: true };
      }
      if (scope.mode === 'allowlist') {
        return { includeChecked: true, includeLocked: true, excludeChecked: false, excludeLocked: true };
      }
      if (scope.mode === 'blocklist') {
        return { includeChecked: false, includeLocked: true, excludeChecked: true, excludeLocked: true };
      }
      return {
        includeChecked: scope.includeEnabled === true,
        includeLocked: false,
        excludeChecked: scope.excludeEnabled === true,
        excludeLocked: false,
      };
    };

    const getScopeModeHint = (mode) => {
      if (mode === 'enabled') return '默认只检查 DSH 中已启用的插件。';
      if (mode === 'allowlist') return '只检查白名单中的插件，包括已停用的插件。';
      if (mode === 'blocklist') return '检查除黑名单以外的所有插件，包括已停用的插件。';
      return '检查所有支持更新的已安装插件，包括已停用的插件。';
    };

    const formatScopeReason = (reason, scopeMode) => {
      if (reason === 'all') return scopeMode === 'blocklist' ? '未被黑名单排除' : '全部插件模式';
      if (reason === 'enabled') return '已在 DSH 中启用';
      if (reason === 'disabled') return '已在 DSH 中停用';
      if (reason === 'allowlist') return '位于白名单';
      if (reason === 'not-allowlisted') return '不在白名单中';
      if (reason === 'blocklist') return '位于黑名单';
      if (reason === 'unknown-state') return '无法确定启用状态，已跳过';
      return reason ? `其他原因（${String(reason)}）` : '未提供原因';
    };

    const dedupeList = (list) => {
      if (!Array.isArray(list)) return [];
      const seen = new Set();
      const out = [];
      for (const item of list) {
        if (typeof item !== 'string' || !item || seen.has(item)) continue;
        seen.add(item);
        out.push(item);
      }
      return out;
    };

    const sameStringSet = (listA, listB) => {
      const a = dedupeList(listA);
      const b = dedupeList(listB);
      if (a.length !== b.length) return false;
      const bSet = new Set(b);
      for (const item of a) {
        if (!bSet.has(item)) return false;
      }
      return true;
    };

    const isValidPreviewPayload = (payload, requestedScope) => {
      if (!hasValidUpdateScope(requestedScope)) return false;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
      if (payload.ok !== true) return false;
      if (!Array.isArray(payload.plugins) || !Array.isArray(payload.uninstalled)) return false;

      const pluginCount = payload.plugins.length;
      const pluginNames = new Set();
      let actualIncluded = 0;
      for (const item of payload.plugins) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        if (typeof item.name !== 'string' || !item.name.trim()) return false;
        if (item.installed !== undefined && item.installed !== true) return false;
        if (typeof item.included !== 'boolean') return false;
        if (item.included) actualIncluded += 1;
        pluginNames.add(item.name);
      }
      const actualExcluded = pluginCount - actualIncluded;

      if (payload.total !== undefined && (!Number.isInteger(payload.total) || payload.total !== pluginCount)) {
        return false;
      }
      if (payload.included !== undefined && (!Number.isInteger(payload.included) || payload.included !== actualIncluded)) {
        return false;
      }
      if (payload.excluded !== undefined && (!Number.isInteger(payload.excluded) || payload.excluded !== actualExcluded)) {
        return false;
      }

      const includeSet = new Set(requestedScope.include);
      const excludeSet = new Set(requestedScope.exclude);
      const uninstalledListByName = new Map();
      for (const item of payload.uninstalled) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        if (typeof item.name !== 'string' || !item.name.trim()) return false;
        if (item.list !== 'include' && item.list !== 'exclude') return false;
        if (item.installed !== undefined && item.installed !== false) return false;
        if (item.list === 'include' && !includeSet.has(item.name)) return false;
        if (item.list === 'exclude' && !excludeSet.has(item.name)) return false;
        if (pluginNames.has(item.name)) return false;
        const prevList = uninstalledListByName.get(item.name);
        if (prevList && prevList !== item.list) return false;
        uninstalledListByName.set(item.name, item.list);
      }

      return true;
    };

    const compareText = (a, b) => {
      const sa = String(a || '');
      const sb = String(b || '');
      if (typeof sa.localeCompare === 'function') {
        return sa.localeCompare(sb, 'zh-Hans-CN', { sensitivity: 'base', numeric: true });
      }
      const la = sa.toLowerCase();
      const lb = sb.toLowerCase();
      if (la < lb) return -1;
      if (la > lb) return 1;
      return 0;
    };

    const comparePluginItems = (a, b) => {
      const byTitle = compareText(a.title, b.title);
      if (byTitle !== 0) return byTitle;
      return compareText(a.name, b.name);
    };

    const buildCatalogSnapshot = (previewData, listType, initialList, otherList) => {
      const initialSet = new Set(initialList);
      const otherSet = new Set(otherList);
      const candidateSeen = new Set();
      const candidates = [];

      for (const item of previewData.plugins) {
        if (!item || typeof item.name !== 'string' || !item.name) continue;
        if (candidateSeen.has(item.name)) continue;
        candidateSeen.add(item.name);
        const title =
          typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.name;
        candidates.push({
          name: item.name,
          title,
          version: item.version ? String(item.version) : null,
          enabled: typeof item.enabled === 'boolean' ? item.enabled : null,
        });
      }

      const rankOf = (name) => {
        if (otherSet.has(name)) return 2;
        if (initialSet.has(name)) return 0;
        return 1;
      };
      candidates.sort((a, b) => {
        const ra = rankOf(a.name);
        const rb = rankOf(b.name);
        if (ra !== rb) return ra - rb;
        return comparePluginItems(a, b);
      });

      const uninstalledSeen = new Set();
      const uninstalledNames = [];
      if (Array.isArray(previewData.uninstalled)) {
        for (const item of previewData.uninstalled) {
          if (!item || item.list !== listType || typeof item.name !== 'string' || !item.name) continue;
          if (!initialSet.has(item.name) || uninstalledSeen.has(item.name)) continue;
          uninstalledSeen.add(item.name);
          uninstalledNames.push(item.name);
        }
      }
      uninstalledNames.sort(compareText);

      const unsupportedNames = [];
      for (const name of initialList) {
        if (!candidateSeen.has(name) && !uninstalledSeen.has(name)) {
          unsupportedNames.push(name);
        }
      }
      unsupportedNames.sort(compareText);

      return { candidates, uninstalledNames, unsupportedNames };
    };

    const getInactiveListDialogNotice = (listType, scope) => {
      if (scope.mode === 'all') {
        return listType === 'include'
          ? '当前模式未使用白名单。可以提前编辑，白名单生效后将使用这些设置。'
          : '当前模式未使用黑名单。可以提前编辑，黑名单生效后将使用这些设置。';
      }
      if (scope.mode === 'allowlist') {
        return listType === 'exclude'
          ? '当前模式未使用黑名单。可以提前编辑，黑名单生效后将使用这些设置。'
          : null;
      }
      if (scope.mode === 'blocklist') {
        return listType === 'include'
          ? '当前模式未使用白名单。可以提前编辑，白名单生效后将使用这些设置。'
          : null;
      }
      if (listType === 'include' && !scope.includeEnabled) {
        return '白名单当前已关闭，开启后将使用这些设置。';
      }
      if (listType === 'exclude' && !scope.excludeEnabled) {
        return '黑名单当前已关闭，开启后将使用这些设置。';
      }
      return null;
    };

    const Card = ({ title, hint, children }) =>
      h(
        'section',
        { style: T.card },
        title ? h('div', { style: T.cardTitle }, title) : null,
        hint ? h('div', { style: T.cardHint }, hint) : null,
        children,
      );

    const Row = ({ label, hint, control, first }) =>
      h(
        'div',
        { style: first ? { ...T.row, borderTop: 'none' } : T.row },
        h(
          'div',
          { style: { minWidth: 0, flex: '1 1 auto' } },
          h('div', { style: T.label }, label),
          hint ? h('div', { style: T.hint }, hint) : null,
        ),
        h('div', { style: T.control }, control),
      );

    // 原生风格开关：44×24 圆角胶囊 + 18px 圆点。
    const Toggle = ({ checked, onChange, disabled = false, ariaLabel, title }) =>
      h(
        'button',
        {
          type: 'button',
          role: 'switch',
          disabled: Boolean(disabled),
          'aria-checked': checked ? 'true' : 'false',
          'aria-disabled': disabled ? 'true' : undefined,
          'aria-label': ariaLabel || undefined,
          title: title || undefined,
          onClick: () => {
            if (disabled) return;
            onChange(!checked);
          },
          style: {
            position: 'relative',
            width: 44,
            height: 24,
            borderRadius: 999,
            border: 'none',
            padding: 0,
            cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.55 : 1,
            background: checked
              ? 'var(--dsw-alias-brand-primary, #4c8dff)'
              : 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.16))',
            boxShadow: checked ? 'none' : 'inset 0 0 0 1px var(--dsw-alias-border-l1, rgba(255,255,255,0.22))',
            transition: 'background 120ms ease',
          },
        },
        h('span', {
          style: {
            position: 'absolute',
            top: 3,
            left: checked ? 23 : 3,
            width: 18,
            height: 18,
            borderRadius: '50%',
            background: checked
              ? 'var(--dsw-alias-bg-base, #0f1115)'
              : 'var(--dsw-alias-label-secondary, #c3ccdb)',
            transition: 'left 120ms ease, background 120ms ease',
          },
        }),
      );

    function ScopePreview({ preview, scopeMode, scopeKey, onRefresh }) {
      const [expanded, setExpanded] = useState(false);
      const isCurrent = Boolean(preview && scopeKey && preview.scopeKey === scopeKey);
      const isPending = !isCurrent || Boolean(preview.loading);
      const data = isCurrent && preview.data ? preview.data : null;
      const error = isCurrent && preview.error ? preview.error : null;
      const errorStatus = isCurrent ? preview.errorStatus : null;
      const plugins = data && Array.isArray(data.plugins) ? data.plugins : [];
      const uninstalled = data && Array.isArray(data.uninstalled) ? data.uninstalled : [];
      const includedList = plugins.filter((item) => item && item.included === true);
      const excludedList = plugins.filter((item) => item && item.included !== true);
      const unknownCount = plugins.filter((item) => item && item.reason === 'unknown-state').length;
      const hasDetails = plugins.length > 0 || uninstalled.length > 0;

      const renderPluginRow = (item, index) => {
        const name = item && item.name ? String(item.name) : '';
        const title = item && typeof item.title === 'string' && item.title.trim() ? item.title.trim() : name;
        const metaParts = [];
        if (item && item.version) metaParts.push(`v${item.version}`);
        if (item && item.enabled === true) metaParts.push('已启用');
        else if (item && item.enabled === false) metaParts.push('已停用');
        else if (item && item.reason === 'unknown-state') metaParts.push('状态未知');

        return h(
          'div',
          { key: `${name}-${index}`, style: T.previewItem },
          h(
            'div',
            { style: T.previewItemMain },
            h(
              'div',
              null,
              title,
              metaParts.length
                ? h('span', { style: { ...T.previewItemName, marginLeft: 8 } }, metaParts.join(' · '))
                : null,
            ),
            title !== name ? h('div', { style: T.previewItemName }, name) : null,
          ),
          h('div', { style: T.previewItemReason }, formatScopeReason(item && item.reason, scopeMode)),
        );
      };

      const renderUninstalledRow = (item, index) => {
        const name = item && item.name ? String(item.name) : '';
        const listLabel =
          item && item.list === 'include'
            ? '白名单 · 未安装'
            : item && item.list === 'exclude'
              ? '黑名单 · 未安装'
              : '未安装';
        return h(
          'div',
          { key: `uninstalled-${name}-${index}`, style: T.previewItem },
          h('div', { style: T.previewItemMain }, name),
          h('div', { style: T.previewItemReason }, listLabel),
        );
      };

      let body = null;
      if (isPending && !data) {
        body = h('div', { style: { ...T.hint, marginTop: 8 } }, '正在读取本地插件信息…');
      } else if (error && errorStatus === 503) {
        body = h(
          'div',
          { style: { ...T.warnNotice, marginTop: 8 } },
          h('div', null, '当前 DSH 版本无法读取本地插件列表。请升级 DSH，或使用「全部插件」模式。'),
          h(
            'div',
            { style: { marginTop: 4 } },
            '当前宿主下，除「全部插件」以外的受限模式可能暂停自动检查。切换模式不会清空已保存的名单。',
          ),
          h(
            'div',
            { style: { marginTop: 8 } },
            h('button', { type: 'button', style: S.btn, onClick: onRefresh }, '重试'),
          ),
        );
      } else if (error) {
        body = h(
          'div',
          { style: { ...T.errorNotice, marginTop: 8 } },
          h('div', null, `更新范围预览失败：${error}`),
          h(
            'div',
            { style: { marginTop: 8 } },
            h('button', { type: 'button', style: S.btn, onClick: onRefresh }, '重新加载'),
          ),
        );
      } else if (data) {
        const total = typeof data.total === 'number' ? data.total : plugins.length;
        const included = typeof data.included === 'number' ? data.included : includedList.length;
        const excluded = typeof data.excluded === 'number' ? data.excluded : excludedList.length;
        const summaryParts = [`${included} 个参与检查`, `${excluded} 个跳过`];
        if (uninstalled.length > 0) summaryParts.push(`${uninstalled.length} 个未安装`);

        body = h(
          'div',
          null,
          total === 0
            ? h(
                'div',
                { style: T.previewSummary },
                '当前没有支持更新的已安装插件。',
                uninstalled.length > 0 ? `（${uninstalled.length} 个未安装）` : null,
                isPending ? '（正在刷新…）' : null,
              )
            : h(
                'div',
                { style: T.previewSummary },
                summaryParts.join(' · '),
                isPending ? '（正在刷新…）' : null,
              ),
          total > 0 && included === 0
            ? h('div', { style: { ...T.hint, marginTop: 4 } }, '当前更新范围内没有需要检查的插件。')
            : null,
          unknownCount > 0
            ? h(
                'div',
                { style: { ...T.warnNotice, marginTop: 8 } },
                `⚠ 有 ${unknownCount} 个插件无法确定启用状态，已跳过检查。`,
              )
            : null,
          hasDetails
            ? h(
                'button',
                {
                  type: 'button',
                  style: T.previewToggle,
                  'aria-expanded': expanded ? 'true' : 'false',
                  onClick: () => setExpanded((prev) => !prev),
                },
                expanded ? '▾ 收起插件详情' : '▸ 查看插件详情',
              )
            : null,
          hasDetails && expanded
            ? h(
                'div',
                { style: T.previewList },
                includedList.length
                  ? h(
                      'div',
                      null,
                      h('div', { style: { ...T.previewGroupTitle, marginTop: 0 } }, `参与检查（${includedList.length}）`),
                      includedList.map(renderPluginRow),
                    )
                  : null,
                excludedList.length
                  ? h(
                      'div',
                      null,
                      h('div', { style: T.previewGroupTitle }, `跳过检查（${excludedList.length}）`),
                      excludedList.map(renderPluginRow),
                    )
                  : null,
                uninstalled.length
                  ? h(
                      'div',
                      null,
                      h('div', { style: T.previewGroupTitle }, `未安装（${uninstalled.length}）`),
                      uninstalled.map(renderUninstalledRow),
                    )
                  : null,
              )
            : null,
        );
      }

      return h(
        'div',
        { style: T.previewWrap },
        h(
          'div',
          { style: T.previewHeader },
          h('div', { style: T.label }, '更新范围预览'),
          h(
            'button',
            {
              type: 'button',
              style: T.linkBtn,
              'aria-label': '刷新更新范围预览',
              disabled: isPending,
              onClick: onRefresh,
            },
            '刷新',
          ),
        ),
        body,
        h('div', { style: { ...T.hint, marginTop: 8 } }, '仅使用本地插件信息，不查询远程版本。'),
      );
    }

    function ScopeListDialog({
      listType,
      scope,
      scopeKey,
      preview,
      onRetryPreview,
      onConfirm,
      onCancel,
    }) {
      const isInclude = listType === 'include';
      const titleId = isInclude ? 'dsh-scope-dialog-title-include' : 'dsh-scope-dialog-title-exclude';
      const dialogTitle = isInclude ? '管理白名单' : '管理黑名单';
      const dialogDesc = isInclude
        ? '白名单生效时，即使插件已停用，也会参与更新检查。'
        : '黑名单生效时，名单中的插件不会参与更新检查。';
      const conflictBadgeText = isInclude ? '已在黑名单' : '已在白名单';
      const conflictFooterHint = isInclude
        ? '已在黑名单中的插件，需先从黑名单移除后才能添加。'
        : '已在白名单中的插件，需先从白名单移除后才能添加。';

      const [openedScopeKey] = useState(() => scopeKey);
      const [initialList] = useState(() => dedupeList(isInclude ? scope.include : scope.exclude));
      const [otherList] = useState(() => dedupeList(isInclude ? scope.exclude : scope.include));
      const [draftList, setDraftList] = useState(() => [...initialList]);
      const [search, setSearch] = useState('');
      const [snapshotCatalog, setSnapshotCatalog] = useState(() => {
        if (preview && scopeKey && preview.scopeKey === scopeKey && isValidPreviewPayload(preview.data, JSON.parse(scopeKey))) {
          return buildCatalogSnapshot(preview.data, listType, initialList, otherList);
        }
        return null;
      });

      const dialogRef = useRef(null);
      const searchInputRef = useRef(null);
      const closedRef = useRef(false);

      const cancelOnce = useCallback(() => {
        if (closedRef.current) return;
        closedRef.current = true;
        onCancel();
      }, [onCancel]);

      // 打开时若尚无有效清单，仅在拿到与当前 openedScopeKey 匹配的首份有效清单时固化一次。
      useEffect(() => {
        if (snapshotCatalog) return;
        if (preview && openedScopeKey && preview.scopeKey === openedScopeKey && isValidPreviewPayload(preview.data, JSON.parse(openedScopeKey))) {
          setSnapshotCatalog(buildCatalogSnapshot(preview.data, listType, initialList, otherList));
        }
      }, [snapshotCatalog, preview, openedScopeKey, listType, initialList, otherList]);

      // 打开后焦点进入搜索框。
      useEffect(() => {
        if (searchInputRef.current && typeof searchInputRef.current.focus === 'function') {
          searchInputRef.current.focus();
        }
      }, []);

      const handleKeyDown = useCallback(
        (event) => {
          if (!event || event.defaultPrevented) return;
          if (event.key === 'Escape') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            cancelOnce();
            return;
          }
          if (event.key === 'Tab' && dialogRef.current && typeof dialogRef.current.querySelectorAll === 'function') {
            const nodes = dialogRef.current.querySelectorAll(
              'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            );
            const focusable = Array.prototype.slice.call(nodes || []);
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            const active = typeof document !== 'undefined' ? document.activeElement : null;
            if (event.shiftKey && active === first) {
              if (typeof event.preventDefault === 'function') event.preventDefault();
              if (typeof last.focus === 'function') last.focus();
            } else if (!event.shiftKey && active === last) {
              if (typeof event.preventDefault === 'function') event.preventDefault();
              if (typeof first.focus === 'function') first.focus();
            }
          }
        },
        [cancelOnce],
      );

      useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
        document.addEventListener('keydown', handleKeyDown);
        return () => {
          if (typeof document.removeEventListener === 'function') {
            document.removeEventListener('keydown', handleKeyDown);
          }
        };
      }, [handleKeyDown]);

      const otherSet = new Set(otherList);
      const draftSet = new Set(draftList);
      const trimmedSearch = search.trim();
      const normalizedQuery = trimmedSearch.toLowerCase();
      const isSearching = normalizedQuery.length > 0;

      const isCurrentPreview = Boolean(preview && openedScopeKey && preview.scopeKey === openedScopeKey);
      const inactiveNotice = getInactiveListDialogNotice(listType, scope);

      const candidates = snapshotCatalog ? snapshotCatalog.candidates : [];
      const activeUninstalled = snapshotCatalog
        ? snapshotCatalog.uninstalledNames.filter((name) => draftSet.has(name))
        : [];
      const activeUnsupported = snapshotCatalog
        ? snapshotCatalog.unsupportedNames.filter((name) => draftSet.has(name))
        : [];

      const matchesCandidate = (item) => {
        if (!isSearching) return true;
        return (
          item.title.toLowerCase().includes(normalizedQuery) ||
          item.name.toLowerCase().includes(normalizedQuery)
        );
      };
      const matchesName = (name) => {
        if (!isSearching) return true;
        return name.toLowerCase().includes(normalizedQuery);
      };

      const visibleCandidates = candidates.filter(matchesCandidate);
      const visibleUninstalled = activeUninstalled.filter(matchesName);
      const visibleUnsupported = activeUnsupported.filter(matchesName);
      const totalVisibleMatches =
        visibleCandidates.length + visibleUninstalled.length + visibleUnsupported.length;

      const editableVisibleCandidates = visibleCandidates.filter((item) => !otherSet.has(item.name));
      const selectedEditableVisibleCount = editableVisibleCandidates.filter((item) =>
        draftSet.has(item.name),
      ).length;
      const hasConflicts = candidates.some((item) => otherSet.has(item.name));

      const canSelectAll =
        Boolean(snapshotCatalog) &&
        editableVisibleCandidates.length > 0 &&
        selectedEditableVisibleCount < editableVisibleCandidates.length;
      const canDeselectAll = Boolean(snapshotCatalog) && selectedEditableVisibleCount > 0;
      const canConfirm = Boolean(snapshotCatalog);

      const toggleCandidate = (name) => {
        if (otherSet.has(name)) return;
        setDraftList((prev) => {
          if (prev.includes(name)) return prev.filter((item) => item !== name);
          return [...prev, name];
        });
      };

      const removeRetained = (name) => {
        setDraftList((prev) => prev.filter((item) => item !== name));
      };

      const handleSelectAll = () => {
        if (!snapshotCatalog) return;
        setDraftList((prev) => {
          const next = [...prev];
          const existing = new Set(prev);
          for (const item of editableVisibleCandidates) {
            if (!otherSet.has(item.name) && !existing.has(item.name)) {
              existing.add(item.name);
              next.push(item.name);
            }
          }
          return next;
        });
      };

      const handleDeselectAll = () => {
        if (!snapshotCatalog) return;
        const removeSet = new Set(editableVisibleCandidates.map((item) => item.name));
        setDraftList((prev) => prev.filter((item) => !removeSet.has(item)));
      };

      const handleConfirm = () => {
        if (!canConfirm || closedRef.current) return;
        closedRef.current = true;
        onConfirm(listType, draftList.filter((name) => !otherSet.has(name)));
      };

      const renderStatusMeta = (item) => {
        if (item.enabled === true) return '● 已启用';
        if (item.enabled === false) return '○ 已停用';
        return '状态未知';
      };

      const renderCandidateRow = (item) => {
        const conflicted = otherSet.has(item.name);
        const checked = !conflicted && draftSet.has(item.name);
        const ariaLabel = item.title !== item.name ? `${item.title} (${item.name})` : item.name;

        const content = [
          h('input', {
            key: 'checkbox',
            type: 'checkbox',
            checked,
            disabled: conflicted,
            'aria-disabled': conflicted ? 'true' : undefined,
            'aria-label': ariaLabel,
            onChange: () => {
              if (conflicted) return;
              toggleCandidate(item.name);
            },
            style: { marginTop: 3, flexShrink: 0, cursor: conflicted ? 'not-allowed' : 'pointer' },
          }),
          h(
            'div',
            { key: 'main', style: T.dialogItemMain },
            h('div', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary, #e8eaed)' } }, item.title),
            item.title !== item.name ? h('div', { style: T.previewItemName }, item.name) : null,
          ),
          h(
            'div',
            { key: 'meta', style: T.dialogItemMeta },
            item.version ? h('span', null, `v${item.version}`) : null,
            conflicted
              ? h('span', { style: T.dialogConflictBadge }, conflictBadgeText)
              : h('span', null, renderStatusMeta(item)),
          ),
        ];

        if (conflicted) {
          return h('div', { key: item.name, style: T.dialogItemDisabled }, content);
        }
        return h('label', { key: item.name, style: T.dialogItem }, content);
      };

      let bodyContent = null;
      if (!snapshotCatalog) {
        if (isCurrentPreview && preview.error && preview.errorStatus === 503) {
          bodyContent = h(
            'div',
            { style: { ...T.warnNotice, marginTop: 8 } },
            h('div', null, '当前 DSH 版本无法读取本地插件列表。请升级 DSH，或使用「全部插件」模式。'),
            h('div', { style: { marginTop: 4 } }, '无法保证名单完整性时，暂不允许批量操作或确定覆盖。'),
            h(
              'div',
              { style: { marginTop: 8 } },
              h('button', { type: 'button', style: S.btn, onClick: onRetryPreview }, '重试'),
            ),
          );
        } else if (isCurrentPreview && preview.error) {
          bodyContent = h(
            'div',
            { style: { ...T.errorNotice, marginTop: 8 } },
            h('div', null, `本地插件清单读取失败：${preview.error}`),
            h('div', { style: { marginTop: 4 } }, '无法保证名单完整性时，暂不允许批量操作或确定覆盖。'),
            h(
              'div',
              { style: { marginTop: 8 } },
              h('button', { type: 'button', style: S.btn, onClick: onRetryPreview }, '重试'),
            ),
          );
        } else {
          bodyContent = h('div', { style: { ...T.hint, padding: '16px 0' } }, '正在读取本地插件信息…');
        }
      } else {
        const sections = [];
        if (isSearching && totalVisibleMatches === 0) {
          sections.push(
            h(
              'div',
              { key: 'no-match', style: { ...T.hint, padding: '18px 0', textAlign: 'center' } },
              '没有找到匹配的插件。',
            ),
          );
        } else {
          if (!isSearching && candidates.length === 0) {
            sections.push(
              h(
                'div',
                { key: 'empty-candidates', style: { ...T.hint, padding: '12px 0' } },
                '当前没有支持更新的已安装插件。',
              ),
            );
          }
          if (visibleCandidates.length > 0) {
            sections.push(
              h(
                'div',
                { key: 'candidates' },
                visibleCandidates.map(renderCandidateRow),
              ),
            );
          }
          if (visibleUninstalled.length > 0) {
            sections.push(
              h(
                'div',
                { key: 'uninstalled-group' },
                h('div', { style: T.dialogGroupHeader }, `未安装（${visibleUninstalled.length}）`),
                visibleUninstalled.map((name) =>
                  h(
                    'div',
                    { key: `uninstalled-${name}`, style: T.dialogRetainedRow },
                    h('div', { style: T.dialogItemMain }, name),
                    h(
                      'div',
                      { style: T.dialogItemMeta },
                      h('span', { style: T.dialogBadge }, '未安装'),
                      h(
                        'button',
                        {
                          type: 'button',
                          style: T.dialogSmallBtn,
                          'aria-label': `移除未安装插件 ${name}`,
                          onClick: () => removeRetained(name),
                        },
                        '移除',
                      ),
                    ),
                  ),
                ),
                h(
                  'div',
                  { style: { ...T.hint, marginTop: 6 } },
                  '保留此记录后，重新安装同名插件时会自动恢复名单设置。',
                ),
              ),
            );
          }
          if (visibleUnsupported.length > 0) {
            sections.push(
              h(
                'div',
                { key: 'unsupported-group' },
                h('div', { style: T.dialogGroupHeader }, `当前不支持更新（${visibleUnsupported.length}）`),
                visibleUnsupported.map((name) =>
                  h(
                    'div',
                    { key: `unsupported-${name}`, style: T.dialogRetainedRow },
                    h('div', { style: T.dialogItemMain }, name),
                    h(
                      'div',
                      { style: T.dialogItemMeta },
                      h('span', { style: T.dialogBadge }, '当前不支持更新'),
                      h(
                        'button',
                        {
                          type: 'button',
                          style: T.dialogSmallBtn,
                          'aria-label': `移除当前不支持更新的插件 ${name}`,
                          onClick: () => removeRetained(name),
                        },
                        '移除',
                      ),
                    ),
                  ),
                ),
              ),
            );
          }
        }
        bodyContent = sections;
      }

      const countText =
        isSearching && snapshotCatalog
          ? `找到 ${totalVisibleMatches} 个 · 共选择 ${draftList.length} 项`
          : `已选择 ${draftList.length} 项`;

      return h(
        'div',
        { style: S.backdrop },
        h(
          'div',
          {
            ref: dialogRef,
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': titleId,
            onKeyDown: handleKeyDown,
            style: T.dialogCard,
          },
          h(
            'div',
            { style: T.dialogHeader },
            h(
              'div',
              { style: T.dialogTitleRow },
              h('div', { id: titleId, style: { ...S.title, marginBottom: 0 } }, dialogTitle),
              h(
                'button',
                {
                  type: 'button',
                  style: T.dialogSmallBtn,
                  'aria-label': '关闭',
                  onClick: cancelOnce,
                },
                '×',
              ),
            ),
            h('div', { style: { ...T.hint, marginTop: 4 } }, dialogDesc),
            inactiveNotice
              ? h('div', { style: { ...T.notice, margin: '8px 0 0' } }, inactiveNotice)
              : null,
          ),
          h(
            'div',
            { style: T.dialogControls },
            h(
              'div',
              { style: T.dialogSearchRow },
              h('input', {
                ref: searchInputRef,
                type: 'text',
                value: search,
                placeholder: '搜索插件名称或完整包名',
                'aria-label': '搜索插件名称或完整包名',
                onChange: (event) => setSearch(event.target.value),
                style: T.dialogSearchInput,
              }),
              search
                ? h(
                    'button',
                    {
                      type: 'button',
                      style: T.dialogSmallBtn,
                      onClick: () => setSearch(''),
                    },
                    '清空搜索',
                  )
                : null,
            ),
            h(
              'div',
              { style: T.dialogToolbar },
              h(
                'div',
                { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                h(
                  'button',
                  {
                    type: 'button',
                    style: canSelectAll ? T.dialogSmallBtn : { ...T.dialogSmallBtn, ...T.btnDisabled },
                    disabled: !canSelectAll,
                    onClick: handleSelectAll,
                  },
                  '全选当前列表',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    style: canDeselectAll ? T.dialogSmallBtn : { ...T.dialogSmallBtn, ...T.btnDisabled },
                    disabled: !canDeselectAll,
                    onClick: handleDeselectAll,
                  },
                  '取消全选当前列表',
                ),
              ),
              h('div', { style: { ...T.hint, marginTop: 0 } }, countText),
            ),
          ),
          h('div', { style: T.dialogBody }, bodyContent),
          h(
            'div',
            { style: T.dialogFooter },
            hasConflicts
              ? h('div', { style: { ...T.hint, marginTop: 0, marginBottom: 8 } }, conflictFooterHint)
              : null,
            h(
              'div',
              { style: T.dialogFooterActions },
              h('button', { type: 'button', style: S.btn, onClick: cancelOnce }, '取消'),
              h(
                'button',
                {
                  type: 'button',
                  style: canConfirm ? S.primary : { ...S.primary, ...T.btnDisabled },
                  disabled: !canConfirm,
                  onClick: handleConfirm,
                },
                '确定',
              ),
            ),
          ),
        ),
      );
    }

    function SettingsPage() {
      const [data, setData] = useState(null);
      const [form, setForm] = useState(null);
      const [loadingConfig, setLoadingConfig] = useState(true);
      const [loadError, setLoadError] = useState(null);
      const [log, setLog] = useState([]);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState(null);
      const [error, setError] = useState(null);
      const [preview, setPreview] = useState({
        loading: false,
        data: null,
        scopeKey: null,
        error: null,
        errorStatus: null,
      });
      const [previewNonce, setPreviewNonce] = useState(0);
      const [activeListDialog, setActiveListDialog] = useState(null);

      const hasFormRef = useRef(false);
      const busyRef = useRef(false);
      const previewSeqRef = useRef(0);
      const previewAbortRef = useRef(null);
      const manageIncludeBtnRef = useRef(null);
      const manageExcludeBtnRef = useRef(null);
      const prevDialogRef = useRef(null);

      useEffect(() => {
        const prev = prevDialogRef.current;
        prevDialogRef.current = activeListDialog;
        if (prev && !activeListDialog) {
          const targetRef = prev === 'include' ? manageIncludeBtnRef : manageExcludeBtnRef;
          if (targetRef.current && typeof targetRef.current.focus === 'function') {
            targetRef.current.focus();
          }
        }
      }, [activeListDialog]);

      useEffect(() => {
        hasFormRef.current = Boolean(form);
      }, [form]);

      const loadLog = useCallback(async () => {
        try {
          const payload = await api('/log?limit=40');
          setLog(Array.isArray(payload && payload.entries) ? payload.entries : []);
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
        }
      }, []);

      const load = useCallback(async () => {
        try {
          const payload = await api('/status');
          if (!payload || !payload.config || typeof payload.config !== 'object' || !hasValidUpdateScope(payload.config.updateScope)) {
            throw new Error('配置数据不完整，缺少有效的更新范围配置。');
          }
          setData(payload);
          setForm((prev) => {
            if (prev) return prev;
            return {
              ...payload.config,
              updateScope: cloneUpdateScope(payload.config.updateScope),
            };
          });
          setLoadError(null);
          setLoadingConfig(false);
          setError(null);
        } catch (err) {
          const message = String(err && err.message ? err.message : err);
          setLoadingConfig(false);
          if (!hasFormRef.current) {
            setLoadError(message);
          } else {
            setError(message);
          }
        }
      }, []);

      const reloadConfig = useCallback(() => {
        setLoadingConfig(true);
        setLoadError(null);
        void load();
      }, [load]);

      useEffect(() => {
        void load();
        void loadLog();
      }, [load, loadLog]);

      const scopeKey = form && hasValidUpdateScope(form.updateScope) ? serializeUpdateScope(form.updateScope) : null;

      useEffect(() => {
        if (!scopeKey) return;
        let active = true;
        const seq = ++previewSeqRef.current;
        if (previewAbortRef.current) {
          try {
            previewAbortRef.current.abort();
          } catch {
            /* ignore */
          }
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        previewAbortRef.current = controller;

        setPreview((prev) =>
          prev.scopeKey === scopeKey
            ? { ...prev, loading: true, error: null, errorStatus: null }
            : { loading: true, data: null, scopeKey, error: null, errorStatus: null },
        );

        const requestedScope = JSON.parse(scopeKey);
        const init = {
          method: 'POST',
          body: JSON.stringify({ updateScope: requestedScope }),
        };
        if (controller) init.signal = controller.signal;

        api('/scope/preview', init)
          .then((payload) => {
            if (!active || previewSeqRef.current !== seq) return;
            if (!isValidPreviewPayload(payload, requestedScope)) {
              setPreview({
                loading: false,
                data: null,
                scopeKey,
                error: '预览返回数据格式异常',
                errorStatus: null,
              });
              return;
            }
            setPreview({
              loading: false,
              data: payload,
              scopeKey,
              error: null,
              errorStatus: null,
            });
          })
          .catch((err) => {
            if (!active || previewSeqRef.current !== seq) return;
            if (err && err.name === 'AbortError') return;
            setPreview({
              loading: false,
              data: null,
              scopeKey,
              error: String(err && err.message ? err.message : err),
              errorStatus: err && typeof err.status === 'number' ? err.status : null,
            });
          });

        return () => {
          active = false;
          previewSeqRef.current += 1;
          if (controller) {
            try {
              controller.abort();
            } catch {
              /* ignore */
            }
          }
          if (previewAbortRef.current === controller) {
            previewAbortRef.current = null;
          }
        };
      }, [scopeKey, previewNonce]);

      const patch = (next) => setForm((prev) => ({ ...(prev || {}), ...next }));

      const patchScope = (next) => {
        if (busyRef.current) return;
        setForm((prev) => {
          if (!prev || !hasValidUpdateScope(prev.updateScope)) return prev;
          return {
            ...prev,
            updateScope: {
              ...cloneUpdateScope(prev.updateScope),
              ...next,
            },
          };
        });
      };

      const refreshPreview = useCallback(() => {
        setPreviewNonce((n) => n + 1);
      }, []);

      const openListDialog = useCallback((listType) => {
        if (busyRef.current) return;
        setActiveListDialog(listType);
      }, []);

      const handleListDialogCancel = useCallback(() => {
        setActiveListDialog(null);
      }, []);

      const handleListDialogConfirm = useCallback((listType, nextList) => {
        setActiveListDialog(null);
        if (busyRef.current) return;
        setForm((prev) => {
          if (!prev || !hasValidUpdateScope(prev.updateScope)) return prev;
          const isInclude = listType === 'include';
          const prevList = isInclude ? prev.updateScope.include : prev.updateScope.exclude;
          const otherSet = new Set(isInclude ? prev.updateScope.exclude : prev.updateScope.include);
          const sanitized = dedupeList(nextList).filter((name) => !otherSet.has(name));
          if (sameStringSet(prevList, sanitized)) return prev;
          const nextScope = cloneUpdateScope(prev.updateScope);
          if (isInclude) nextScope.include = sanitized;
          else nextScope.exclude = sanitized;
          return { ...prev, updateScope: nextScope };
        });
      }, []);

      const save = useCallback(async () => {
        if (!form || busyRef.current) return;
        let cooldownToSave = null;
        if (form.cooldownHours !== null) {
          const parsedCooldown = Number(form.cooldownHours);
          if (form.cooldownHours === '' || !Number.isFinite(parsedCooldown) || parsedCooldown < 0 || parsedCooldown > 720) {
            setNote(null);
            setError('新版本冷静期需填写 0–720 之间的小时数（0 表示不等待）');
            return;
          }
          cooldownToSave = parsedCooldown;
        }
        const prevScopeKey = hasValidUpdateScope(form.updateScope) ? serializeUpdateScope(form.updateScope) : null;
        busyRef.current = true;
        setBusy(true);
        setNote(null);
        setError(null);
        try {
          const payload = await api('/config', {
            method: 'POST',
            body: JSON.stringify({
              ...form,
              cooldownHours: cooldownToSave,
              updateScope: cloneUpdateScope(form.updateScope),
            }),
          });
          if (!payload || !payload.config || !hasValidUpdateScope(payload.config.updateScope)) {
            throw new Error('保存返回配置格式异常');
          }
          const nextConfig = {
            ...payload.config,
            updateScope: cloneUpdateScope(payload.config.updateScope),
          };
          setForm(nextConfig);
          setNote(
            typeof payload.config.cooldownHours === 'number'
              ? '已保存，冷静期已同步到当前 profile'
              : '已保存',
          );
          await load();
          if (serializeUpdateScope(nextConfig.updateScope) === prevScopeKey) {
            setPreviewNonce((n) => n + 1);
          }
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }, [form, load]);

      const runNow = useCallback(async () => {
        if (!form || busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        setNote('正在检查…');
        try {
          const payload = await api('/run', { method: 'POST', body: '{}' });
          const result = payload && payload.result;
          setNote(
            payload && payload.skipped
              ? `跳过：${payload.skipped}`
              : result
                ? `检查 ${result.checked || 0} 个，更新 ${(result.applied || []).length} 个，失败 ${(result.failed || []).length} 个`
                : '已完成',
          );
          await load();
          await loadLog();
          setPreviewNonce((n) => n + 1);
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }, [form, load, loadLog]);

      const logSection = [
        h(
          'div',
          { key: 'log-header', style: { display: 'flex', alignItems: 'baseline', gap: 12, margin: '18px 2px 8px' } },
          h('div', { style: { ...T.cardTitle, margin: 0 } }, '更新日志'),
          h(
            'button',
            { style: T.linkBtn, onClick: () => void loadLog() },
            '刷新',
          ),
          data && data.state
            ? h(
                'div',
                { style: { ...T.hint, marginTop: 0, marginLeft: 'auto' } },
                `上次检查 ${fmtTime(data.state.lastCheckAt) || '从未'}　·　今天 ${data.state.lastDay || '-'}` +
                  (data.desktop && data.desktop.isDesktop ? '' : '　·　当前不是桌面端，一键重启不可用'),
              )
            : null,
        ),
        h(
          'div',
          { key: 'log-body', style: T.log },
          log.length
            ? log
                .map(
                  (entry) =>
                    `${fmtTime(entry.at)}  ${entry.level === 'error' ? '✗' : entry.level === 'warn' ? '!' : '·'} ${entry.message || entry.event}`,
                )
                .join('\n')
            : '（还没有记录）',
        ),
      ];

      const introCard = h(
        Card,
        {
          title: '插件自动更新',
          hint:
            '按下方更新范围自动检查已安装插件的更新，并根据设置决定是否安装。新版本有冷静期，可在下方自定义；' +
            '刚发布的版本会晚一点才装得上。安装时插件正在使用（bundle-in-use）会失败，可在开机弹窗里一键处理。',
        },
        null,
      );

      if (!form) {
        return h(
          'div',
          { style: { color: 'var(--dsw-alias-label-primary, #e8eaed)', paddingBottom: 8 } },
          introCard,
          h(
            Card,
            { title: loadingConfig ? '正在读取配置' : '配置读取失败' },
            loadingConfig
              ? h(Row, {
                  first: true,
                  label: '正在读取当前设置…',
                  hint: '读取完成后将显示更新范围与其他设置。',
                  control: null,
                })
              : h(Row, {
                  first: true,
                  label: '无法读取设置',
                  hint: loadError || '未获取到有效配置。为避免覆盖原配置，已禁止保存与立即检查。',
                  control: h('button', { type: 'button', style: S.btn, onClick: reloadConfig }, '重新加载'),
                }),
          ),
          ...logSection,
        );
      }

      const cfg = form;
      const mode = cfg.mode || 'startup';
      const modeHint =
        mode === 'startup'
          ? '每次启动 DSH 时检查一轮（20 分钟内不重复检查）。'
          : mode === 'daily'
            ? '每天到点后的第一轮检查；当天已经检查过就不再重复。'
            : '距上次检查满 N 小时后，下个复查周期自动跑一轮。';
      const scope = cfg.updateScope;
      const sw = getScopeSwitchState(scope);
      const effectiveCooldown =
        data && data.cooldown && typeof data.cooldown.hours === 'number'
          ? data.cooldown.hours
          : 6;

      const includeHintParts = [];
      if (scope.mode === 'all') {
        includeHintParts.push('当前模式不使用白名单。', '开关已锁定关闭。');
      } else if (scope.mode === 'allowlist') {
        includeHintParts.push('只有白名单中的插件会参与更新检查。', '开关已锁定开启。');
      } else if (scope.mode === 'blocklist') {
        includeHintParts.push('当前模式不使用白名单。', '开关已锁定关闭。');
      } else {
        includeHintParts.push('白名单生效时，即使插件已停用，也会参与更新检查。');
        if (scope.includeEnabled && scope.include.length === 0) {
          includeHintParts.push('白名单为空，不会额外加入插件。');
        }
      }

      const excludeHintParts = [];
      if (scope.mode === 'all') {
        excludeHintParts.push('当前模式不使用黑名单。', '开关已锁定关闭。');
      } else if (scope.mode === 'allowlist') {
        excludeHintParts.push('当前模式不使用黑名单。', '开关已锁定关闭。');
      } else if (scope.mode === 'blocklist') {
        excludeHintParts.push('黑名单中的插件不会参与更新检查。', '开关已锁定开启。');
      } else {
        excludeHintParts.push('黑名单生效时，即使插件已启用，也会跳过更新检查。');
        if (scope.excludeEnabled && scope.exclude.length === 0) {
          excludeHintParts.push('黑名单为空，不会额外排除插件。');
        }
      }

      let scopeEmptyNotice = null;
      if (scope.mode === 'allowlist' && scope.include.length === 0) {
        scopeEmptyNotice = h('div', { style: T.warnNotice }, '⚠ 白名单为空，当前不会检查任何插件。');
      } else if (scope.mode === 'blocklist' && scope.exclude.length === 0) {
        scopeEmptyNotice = h('div', { style: T.notice }, '黑名单为空，当前将检查全部支持更新的插件。');
      } else if (
        scope.mode === 'enabled' &&
        (!scope.includeEnabled || scope.include.length === 0) &&
        (!scope.excludeEnabled || scope.exclude.length === 0)
      ) {
        scopeEmptyNotice = h('div', { style: T.notice }, '当前仅检查已启用的插件。');
      }

      return h(
        'div',
        { style: { color: 'var(--dsw-alias-label-primary, #e8eaed)', paddingBottom: 8 } },

        introCard,

        h(
          Card,
          { title: '检查时机' },
          h(Row, {
            first: true,
            label: '何时检查',
            hint: modeHint,
            control: h(
              'select',
              {
                style: T.select,
                value: mode,
                onChange: (event) => patch({ mode: event.target.value }),
              },
              h('option', { value: 'startup' }, '每次打开 DSH'),
              h('option', { value: 'daily' }, '每天定时'),
              h('option', { value: 'interval' }, '每隔一段时间'),
            ),
          }),
          mode === 'daily'
            ? h(Row, {
                label: '每天几点',
                hint: '当地时间，到点后自动跑一轮。',
                control: h('input', {
                  type: 'time',
                  style: T.input,
                  value: cfg.dailyAt || '09:30',
                  onChange: (event) => patch({ dailyAt: event.target.value }),
                }),
              })
            : null,
          mode === 'interval'
            ? h(Row, {
                label: '检查间隔',
                hint: '1–48 小时，跨重启保留。',
                control: [
                  h('input', {
                    key: 'hours',
                    type: 'number',
                    min: 1,
                    max: 48,
                    style: T.input,
                    value: cfg.intervalHours || 6,
                    onChange: (event) => patch({ intervalHours: Number(event.target.value) || 6 }),
                  }),
                  h('span', { key: 'unit', style: T.unit }, '小时'),
                ],
              })
            : null,
        ),

        h(
          Card,
          { title: '更新范围' },
          h(Row, {
            first: true,
            label: '更新模式',
            hint: getScopeModeHint(scope.mode),
            control: h(
              'select',
              {
                style: busy ? { ...T.select, ...T.btnDisabled } : T.select,
                value: scope.mode,
                disabled: busy,
                onChange: (event) => {
                  if (busy || busyRef.current) return;
                  patchScope({ mode: event.target.value });
                },
              },
              SCOPE_MODE_OPTIONS.map((opt) => h('option', { key: opt.value, value: opt.value }, opt.label)),
            ),
          }),
          h(Row, {
            label: `白名单（${scope.include.length}）`,
            hint: includeHintParts.join(' '),
            control: [
              h(
                'button',
                {
                  key: 'manage-include',
                  ref: manageIncludeBtnRef,
                  type: 'button',
                  style: busy ? { ...S.btn, ...T.btnDisabled } : S.btn,
                  disabled: busy,
                  'aria-disabled': busy ? 'true' : undefined,
                  'aria-label': '管理白名单',
                  onClick: () => openListDialog('include'),
                },
                '管理',
              ),
              h(Toggle, {
                key: 'toggle-include',
                checked: sw.includeChecked,
                disabled: sw.includeLocked || busy,
                ariaLabel: sw.includeLocked ? '白名单开关（由当前模式决定）' : '白名单开关',
                title: sw.includeLocked ? '由当前模式决定' : undefined,
                onChange: (value) => patchScope({ includeEnabled: value }),
              }),
            ],
          }),
          h(Row, {
            label: `黑名单（${scope.exclude.length}）`,
            hint: excludeHintParts.join(' '),
            control: [
              h(
                'button',
                {
                  key: 'manage-exclude',
                  ref: manageExcludeBtnRef,
                  type: 'button',
                  style: busy ? { ...S.btn, ...T.btnDisabled } : S.btn,
                  disabled: busy,
                  'aria-disabled': busy ? 'true' : undefined,
                  'aria-label': '管理黑名单',
                  onClick: () => openListDialog('exclude'),
                },
                '管理',
              ),
              h(Toggle, {
                key: 'toggle-exclude',
                checked: sw.excludeChecked,
                disabled: sw.excludeLocked || busy,
                ariaLabel: sw.excludeLocked ? '黑名单开关（由当前模式决定）' : '黑名单开关',
                title: sw.excludeLocked ? '由当前模式决定' : undefined,
                onChange: (value) => patchScope({ excludeEnabled: value }),
              }),
            ],
          }),
          scopeEmptyNotice,
          h(ScopePreview, {
            preview,
            scopeMode: scope.mode,
            scopeKey,
            onRefresh: refreshPreview,
          }),
        ),

        h(
          Card,
          { title: '行为' },
          h(Row, {
            first: true,
            label: '新版本冷静期',
            hint:
              '新版本发布后至少等待多少小时再自动安装；0 表示不等待。保存时同步到当前 profile 的 pnpm-workspace.yaml（minimumReleaseAge），下一次检查生效。' +
              (data && data.cooldown && typeof data.cooldown.hours === 'number'
                ? ` 当前 profile 值：${data.cooldown.hours} 小时。`
                : ''),
            control: [
              h('input', {
                key: 'cooldown',
                type: 'number',
                min: 0,
                max: 720,
                step: 0.5,
                style: T.input,
                value: cfg.cooldownHours === null ? effectiveCooldown : (cfg.cooldownHours ?? ''),
                onChange: (event) => {
                  const value = event.target.value;
                  patch({ cooldownHours: value === '' ? '' : Number(value) });
                },
              }),
              h('span', { key: 'unit', style: T.unit }, '小时'),
            ],
          }),
          h(Row, {
            label: '启用自动检查',
            hint: '关掉后不再自动检查更新（手动「立即检查」仍然可用）。',
            control: h(Toggle, {
              checked: cfg.enabled !== false,
              onChange: (value) => patch({ enabled: value }),
            }),
          }),
          h(Row, {
            label: '发现更新就自动安装',
            hint: '关掉则只检查、不安装。',
            control: h(Toggle, {
              checked: cfg.autoApply !== false,
              onChange: (value) => patch({ autoApply: value }),
            }),
          }),
          h(Row, {
            label: '开机弹窗汇报结果',
            hint: '当天第一次打开 DSH 时，弹窗列出已更新与失败的插件；点「稍后」当天不再弹。',
            control: h(Toggle, {
              checked: cfg.popupEnabled !== false,
              onChange: (value) => patch({ popupEnabled: value }),
            }),
          }),
        ),

        h(
          Card,
          { title: '操作' },
          h(Row, {
            first: true,
            label: '保存设置',
            hint: note || '改动会写进 config.json，重载后仍然保留。',
            control: h(
              'div',
              { style: { display: 'flex', gap: 8 } },
              h('button', { style: S.btn, disabled: busy || !form, onClick: () => void runNow() }, '立即检查'),
              h('button', { style: S.primary, disabled: busy || !form, onClick: () => void save() }, '保存'),
            ),
          }),
          error
            ? h(Row, {
                label: '出错了',
                hint: String(error),
                control: null,
              })
            : null,
        ),

        ...logSection,
        activeListDialog
          ? h(ScopeListDialog, {
              key: activeListDialog,
              listType: activeListDialog,
              scope,
              scopeKey,
              preview,
              onRetryPreview: refreshPreview,
              onConfirm: handleListDialogConfirm,
              onCancel: handleListDialogCancel,
            })
          : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'dsh-auto-update-popup', order: 62 }, UpdatePopup),
        );
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-auto-update-settings',
              order: 63,
              label: () => {
                const locale = (() => {
                  try {
                    return ctx.get('locale')?.getLocale()?.active || 'zh-CN';
                  } catch {
                    return 'zh-CN';
                  }
                })();
                return String(locale).toLowerCase().startsWith('en') ? 'Plugin auto update' : '插件自动更新';
              },
            },
            SettingsPage,
          ),
        );
      },
    };
  },
});
