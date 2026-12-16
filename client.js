/**
 * 伴侣模式 · 设置页（客户端模块）。
 *
 * 席位：settings.section，id = companion-mode。
 * 数据：同源 POST /api/companion-mode/{state,action,upload}（宿主侧插件注册）。
 * 纯 React 函数组件，无构建步骤，不依赖宿主 UI 组件库。
 */
window.__ModuleLoader__.load({
  id: 'dsh-companion-qqbot',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const react = require('react')
    const h = react.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = react

    const BRIDGE_PATH = 'api/companion-mode'
    const bridgeUrl = (endpoint) => new URL(`${BRIDGE_PATH}/${endpoint}`, document.baseURI).toString()

    async function post(endpoint, body) {
      const response = await fetch(bridgeUrl(endpoint), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body ?? {}),
      })
      const text = await response.text()
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        payload = { ok: false, code: 'bad-response', message: text.slice(0, 200) || `HTTP ${response.status}` }
      }
      if (!response.ok && payload?.ok !== false) {
        return { ok: false, code: `http-${response.status}`, message: payload?.error ?? `HTTP ${response.status}` }
      }
      return payload
    }

    // ── 基础样式 ────────────────────────────────────────────────────────────
    // 注意：不要用 --dsw-alias-brand-primary 当按钮底色。它在深色主题里是
    // 近白色（neutral-bluish-50），白底白字就成了「白色方框按钮」。
    // 填充色用 state-business-primary，文字强调用 alias-link。
    const C = {
      bg: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      bg2: 'var(--dsw-alias-bg-layer-2, #fafafa)',
      bg3: 'var(--dsw-specific-sidebar-fill, #f4f4f5)',
      border: 'var(--dsw-alias-border-l1, #e6e6e6)',
      border2: 'var(--dsw-alias-border-l2, #d4d4d4)',
      text: 'var(--dsw-alias-label-primary, #1a1a1a)',
      sub: 'var(--dsw-alias-label-secondary, #6b6b6b)',
      brand: 'var(--dsw-alias-state-business-primary, #4176e6)',
      accent: 'var(--dsw-alias-link, #4176e6)',
      onBrand: 'var(--dsw-alias-label-primary-inverted, var(--dsw-alias-bg-layer-1, #ffffff))',
      danger: 'var(--dsw-alias-state-error-primary, #d93025)',
      success: 'var(--dsw-alias-state-success-primary, #1a7f37)',
      warn: 'var(--dsw-alias-state-warn-primary, #b25e00)',
      input: 'var(--dsw-specific-input-major, #f6f6f7)',
    }

    const S = {
      root: { color: C.text, fontSize: 13, lineHeight: 1.6, display: 'flex', flexDirection: 'column', gap: 14 },
      tabs: { display: 'flex', gap: 6, borderBottom: `1px solid ${C.border}`, paddingBottom: 8, flexWrap: 'wrap' },
      tab: (active) => ({
        padding: '5px 12px',
        borderRadius: 8,
        cursor: 'pointer',
        border: `1px solid ${active ? C.brand : 'transparent'}`,
        background: active ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 12%, transparent)' : 'transparent',
        color: active ? C.accent : C.sub,
        fontSize: 13,
      }),
      panel: { border: `1px solid ${C.border}`, borderRadius: 10, background: C.bg, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 },
      panelTitle: { fontSize: 13, fontWeight: 600, margin: 0, display: 'flex', alignItems: 'center', gap: 8 },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      col: { display: 'flex', flexDirection: 'column', gap: 6 },
      label: { fontSize: 12, color: C.sub },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 9px',
        fontSize: 13,
        color: C.text,
        background: C.input,
        border: `1px solid ${C.border}`,
        borderRadius: 7,
        outline: 'none',
        fontFamily: 'inherit',
      },
      textarea: {
        width: '100%',
        boxSizing: 'border-box',
        minHeight: 72,
        padding: '6px 9px',
        fontSize: 13,
        color: C.text,
        background: C.input,
        border: `1px solid ${C.border}`,
        borderRadius: 7,
        outline: 'none',
        resize: 'vertical',
        fontFamily: 'inherit',
        lineHeight: 1.6,
      },
      button: (kind, disabled) => {
        const map = {
          primary: { color: C.onBrand, background: C.brand, border: `1px solid ${C.brand}` },
          ghost: { color: C.text, background: C.bg3, border: `1px solid ${C.border}` },
          danger: { color: C.danger, background: 'transparent', border: `1px solid ${C.border2}` },
          link: { color: C.accent, background: 'transparent', border: '1px solid transparent', padding: '2px 4px' },
        }
        return {
          ...(map[kind] ?? map.ghost),
          padding: kind === 'link' ? '2px 4px' : '5px 11px',
          fontSize: 12.5,
          borderRadius: 7,
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.5 : 1,
          fontFamily: 'inherit',
          whiteSpace: 'nowrap',
        }
      },
      badge: (tone) => ({
        fontSize: 11.5,
        padding: '1px 7px',
        borderRadius: 999,
        border: `1px solid ${tone === 'danger' ? C.danger : tone === 'success' ? C.success : C.border2}`,
        color: tone === 'danger' ? C.danger : tone === 'success' ? C.success : C.sub,
        background: 'transparent',
        whiteSpace: 'nowrap',
      }),
      hr: { border: 0, borderTop: `1px solid ${C.border}`, margin: '2px 0' },
      hint: { fontSize: 11.5, color: C.sub, margin: 0 },
      docLink: { color: C.accent, textDecoration: 'none', cursor: 'pointer' },
      error: { fontSize: 12, color: C.danger, margin: 0, whiteSpace: 'pre-wrap' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11.5, color: C.sub, wordBreak: 'break-all' },
      prose: {
        marginTop: 6,
        padding: '8px 10px',
        maxHeight: 360,
        overflow: 'auto',
        background: C.input,
        border: `1px solid ${C.border}`,
        borderRadius: 7,
        whiteSpace: 'pre-wrap',
        fontSize: 12.5,
        lineHeight: 1.7,
      },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
      th: { textAlign: 'left', padding: '4px 6px', borderBottom: `1px solid ${C.border}`, color: C.sub, fontWeight: 500 },
      td: { padding: '4px 6px', borderBottom: `1px solid ${C.border}` },
    }

    let stylesInstalled = false
    function installStyles() {
      if (stylesInstalled || typeof document === 'undefined') return
      stylesInstalled = true
      const style = document.createElement('style')
      style.setAttribute('data-dsh-companion-mode', '')
      style.textContent = `
.dsh-cm input:focus, .dsh-cm textarea:focus, .dsh-cm select:focus { border-color: var(--dsw-alias-state-business-primary, #4176e6) !important; }
.dsh-cm input[type="checkbox"], .dsh-cm input[type="radio"] { accent-color: var(--dsw-alias-state-business-primary, #4176e6); margin: 0; }
.dsh-cm button:hover:not(:disabled) { filter: brightness(0.96); }
.dsh-cm a.dsh-cm-doc:hover { text-decoration: underline; }
.dsh-cm ::-webkit-scrollbar { width: 8px; height: 8px; }
.dsh-cm ::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l2, #d4d4d4); border-radius: 4px; }
`
      document.head.appendChild(style)
    }

    // ── 小组件 ──────────────────────────────────────────────────────────────
    function Btn({ kind = 'ghost', children, onClick, disabled, title }) {
      return h('button', { type: 'button', style: S.button(kind, disabled), onClick, disabled, title }, children)
    }

    function Input({ value, onChange, placeholder, type = 'text', style }) {
      return h('input', {
        className: 'dsh-cm-input',
        type,
        value: value ?? '',
        placeholder,
        style: { ...S.input, ...(style ?? {}) },
        onChange: (event) => onChange?.(event.target.value),
      })
    }

    function TextArea({ value, onChange, placeholder, rows, style }) {
      return h('textarea', {
        value: value ?? '',
        placeholder,
        rows,
        style: { ...S.textarea, ...(style ?? {}) },
        onChange: (event) => onChange?.(event.target.value),
      })
    }

    function Select({ value, onChange, options }) {
      return h(
        'select',
        {
          value: value ?? '',
          style: { ...S.input, cursor: 'pointer' },
          onChange: (event) => onChange?.(event.target.value),
        },
        options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
      )
    }

    function Field(props) {
      const { label, hint } = props
      const kids = Array.isArray(props.children) ? props.children : [props.children]
      return h(
        'div',
        { style: S.col },
        h('div', { style: S.label }, label),
        ...kids.filter((child) => child !== undefined && child !== null && child !== false),
        hint ? h('p', { style: S.hint }, hint) : null,
      )
    }

    function Switch({ checked, onChange, label }) {
      return h(
        'label',
        { style: { ...S.row, cursor: 'pointer' } },
        h('input', { type: 'checkbox', checked: checked === true, onChange: (event) => onChange?.(event.target.checked) }),
        h('span', null, label),
      )
    }

    // ── 人设卡 ──────────────────────────────────────────────────────────────
    function CardsTab({ view, run, busy }) {
      const [draftName, setDraftName] = useState('')
      const [draftBody, setDraftBody] = useState('')
      const [editing, setEditing] = useState(null)
      const cards = view.cards ?? []
      const templates = view.templates ?? []
      const limitReached = cards.length >= (view.cardsMax ?? 5)

      const create = async () => {
        const result = await run('card.create', { name: draftName, body: draftBody })
        if (result?.ok) {
          setDraftName('')
          setDraftBody('')
        }
      }

      const templatePanel = h(
        'div',
        { style: S.panel },
        h(
          'div',
          { style: S.row },
          h('h4', { style: S.panelTitle }, '内置模板'),
          h('span', { style: S.badge() }, `${templates.length} 张 · 不占自定义卡名额`),
        ),
        h(
          'p',
          { style: S.hint },
          '点「启用」立即生效；模板自带调好的七档好感文案。想改文案可在「状态与记忆」里覆盖，想完全自定义再新建一张卡。',
        ),
        templates.length === 0
          ? h('p', { style: S.hint }, '当前插件没有内置模板。')
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              templates.map((template) => {
                const active = template.isActive === true || view.activeCardId === template.id
                return h(
                  'div',
                  { key: template.id, style: { ...S.panel, background: C.bg2, padding: 10 } },
                  h(
                    'div',
                    { style: S.row },
                    h('strong', null, template.name),
                    h('span', { style: S.badge() }, template.tagline),
                    active ? h('span', { style: S.badge('success') }, '已启用') : null,
                    h('div', { style: { flex: 1 } }),
                    Btn({
                      kind: active ? 'ghost' : 'primary',
                      disabled: busy,
                      onClick: () => run('card.enable', { id: active ? null : template.id }),
                      children: active ? '停用' : '启用',
                    }),
                  ),
                  h('p', { style: S.hint }, template.description),
                  h('p', { style: { ...S.hint, whiteSpace: 'pre-wrap' } }, template.bodyExcerpt || ''),
                  h(
                    'details',
                    { style: { marginTop: 2 } },
                    h(
                      'summary',
                      { style: { cursor: 'pointer', color: C.accent, fontSize: 12 } },
                      `查看完整人设提示词（${String(template.body ?? '').length} 字）`,
                    ),
                    h('div', { style: S.prose }, template.body || '（正文为空）'),
                  ),
                )
              }),
            ),
      )

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        templatePanel,
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '人设卡'),
            h('span', { style: S.badge() }, `${cards.length}/${view.cardsMax ?? 5}`),
            h('div', { style: { flex: 1 } }),
            h(
              'div',
              { style: S.row },
              h(
                'label',
                { style: { ...S.row, gap: 4, cursor: 'pointer' } },
                h('input', {
                  type: 'radio',
                  name: 'dsh-cm-active-card',
                  checked: view.activeCardId === null,
                  onChange: () => run('card.enable', { id: null }),
                }),
                h('span', { style: S.label }, '不启用（使用「默认」桶）'),
              ),
            ),
          ),
          h(
            'p',
            { style: S.hint },
            '最多 5 张自定义卡；内置模板不计入上限。单选启用。删除会连同该卡的好感、情绪、记忆与分析日志一起删除，数据不迁移也不合并。',
          ),
          cards.length === 0
            ? h('p', { style: S.hint }, '还没有人设卡。')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                cards.map((card) =>
                  h(
                    'div',
                    { key: card.id, style: { ...S.panel, background: C.bg2, padding: 10 } },
                    h(
                      'div',
                      { style: S.row },
                      h('input', {
                        type: 'radio',
                        name: 'dsh-cm-active-card',
                        checked: view.activeCardId === card.id,
                        onChange: () => run('card.enable', { id: card.id }),
                        title: '启用这张卡',
                      }),
                      editing?.id === card.id
                        ? h(Input, { value: editing.name, onChange: (name) => setEditing({ ...editing, name }), style: { maxWidth: 240 } })
                        : h('strong', null, card.name),
                      view.activeCardId === card.id ? h('span', { style: S.badge('success') }, '已启用') : null,
                      h('div', { style: { flex: 1 } }),
                      editing?.id === card.id
                        ? h(
                            'div',
                            { style: S.row },
                            h(
                              'button',
                              {
                                type: 'button',
                                style: S.button('primary'),
                                disabled: busy,
                                onClick: async () => {
                                  await run('card.update', { id: card.id, name: editing.name, body: editing.body })
                                  setEditing(null)
                                },
                              },
                              '保存',
                            ),
                            Btn({ kind: 'ghost', onClick: () => setEditing(null), children: '取消' }),
                          )
                        : h(
                            'div',
                            { style: S.row },
                            Btn({
                              kind: 'link',
                              onClick: () => setEditing({ id: card.id, name: card.name, body: card.body }),
                              children: '编辑',
                            }),
                            Btn({
                              kind: 'danger',
                              onClick: () => {
                                if (!window.confirm(`删除人设卡「${card.name}」？该卡的好感、情绪、记忆与分析日志会一起删除。`)) return
                                void run('card.delete', { id: card.id })
                              },
                              children: '删除',
                            }),
                          ),
                    ),
                    editing?.id === card.id
                      ? h(TextArea, { value: editing.body, onChange: (body) => setEditing({ ...editing, body }), rows: 6 })
                      : h('p', { style: { ...S.hint, whiteSpace: 'pre-wrap' } }, card.bodyExcerpt || '（正文为空）'),
                  ),
                ),
              ),
          h('hr', { style: S.hr }),
          h(
            'div',
            { style: S.col },
            h('div', { style: S.label }, '新建人设卡'),
            h(Input, { value: draftName, onChange: setDraftName, placeholder: '名称（最多 40 字）' }),
            h(TextArea, { value: draftBody, onChange: setDraftBody, placeholder: '人设正文：身份、说话方式、边界、口头禅……', rows: 5 }),
            h(
              'div',
              { style: S.row },
              h(
                'button',
                {
                  type: 'button',
                  style: S.button('primary', busy || limitReached),
                  disabled: busy || limitReached,
                  onClick: () => void create(),
                },
                limitReached ? '已达上限' : '添加',
              ),
              h('span', { style: S.hint }, '正文会原样进入系统提示词，支持 Markdown。'),
            ),
          ),
        ),
      )
    }

    // ── 状态 ────────────────────────────────────────────────────────────────
    function StateTab({ view, run, busy, userKey, onSelectUser }) {
      const users = view.users ?? []
      const selectedUserKey = userKey ?? view.selectedUserKey ?? users[0]?.userKey ?? 'local'
      const selectedUser = users.find((entry) => entry.userKey === selectedUserKey) ?? view.selectedUser ?? {}
      const isolation = view.isolation ?? {}
      const [selected, setSelected] = useState(view.buckets?.[0]?.id ?? 'default')
      const bucket = (view.buckets ?? []).find((entry) => entry.id === selected) ?? view.buckets?.[0]
      const [tiers, setTiers] = useState(null)
      const [profileDraft, setProfileDraft] = useState(null)
      useEffect(() => {
        setTiers(bucket ? { ...bucket.tiers } : null)
      }, [bucket?.id, bucket?.state?.updatedAt])
      useEffect(() => {
        setProfileDraft(
          bucket?.profile
            ? {
                initialAffection: bucket.profile.initialAffection,
                emotionWeights: [...(bucket.profile.emotionWeights ?? [])],
              }
            : null,
        )
      }, [bucket?.id, bucket?.profile?.initialAffection, (bucket?.profile?.emotionWeights ?? []).join(',')])
      if (!bucket) return h('p', { style: S.hint }, '暂无可用数据桶。')

      const tierKeys = ['-1', '0', '1', '2', '3', '4', '5']
      const profile = profileDraft ?? {
        initialAffection: bucket.profile?.initialAffection ?? view.initialAffection ?? 1,
        emotionWeights: bucket.profile?.emotionWeights ?? view.defaultEmotionWeights ?? [10, 30, 40, 20],
      }
      const updateProfile = (patch) => setProfileDraft({ ...profile, ...patch })
      const affectionValues = view.affectionValues ?? [-1, 0, 1, 2, 3, 4, 5]
      const emotionValues = view.emotionValues ?? [0, 1, 2, 3]
      const emotionLabels = view.emotionLabels ?? {}

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '数据用户'),
            h(
              'div',
              { style: { maxWidth: 320 } },
              h(Select, {
                value: selectedUserKey,
                onChange: (next) => onSelectUser?.(next),
                options: users.map((entry) => ({
                  value: entry.userKey,
                  label: `${entry.label}${entry.sessionCount ? ` · ${entry.sessionCount} 个会话` : ''}${
                    entry.lastActiveText && entry.lastActiveText !== '—' ? ` · 最近 ${entry.lastActiveText}` : ''
                  }`,
                })),
              }),
            ),
            h('div', { style: { flex: 1 } }),
            h(
              'span',
              { style: S.badge(selectedUser.isLocal ? undefined : isolation.enabled === false ? undefined : 'success') },
              selectedUser.isLocal ? '本机桶' : isolation.enabled === false ? '旧用户桶（未合并）' : '已隔离',
            ),
          ),
          h('p', { style: S.hint }, isolation.note ?? '私聊按 QQ 用户隔离；群聊按群隔离。'),
          h(
            'p',
            { style: S.hint },
            isolation.enabled === false
              ? '配置里关闭了多用户隔离：所有会话共用本机桶，行为与 0.3.x 相同。旧用户的数据桶不会自动合并，仍可在上面的下拉框里切换查看或清理。'
              : isolation.available === false
                ? `未读到 qqbot 的会话映射（${isolation.qqbotDataDir || '~/.dsh-qqbot'}/model-prefs.json）：当前只显示本机桶。收到第一条 QQ 消息后会出现对应的用户。`
                : `每个人设卡的状态、情绪、长期记忆与复盘进度都按用户分开存放；人设卡本身（正文、档位文案）仍是全局共享的。`,
          ),
        ),
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '状态'),
            h(
              'div',
              { style: { maxWidth: 260 } },
              h(Select, {
                value: bucket.id,
                onChange: setSelected,
                options: view.buckets.map((entry) => ({
                  value: entry.id,
                  label: `${entry.name}${entry.isActive ? '（生效中）' : ''}`,
                })),
              }),
            ),
            h('div', { style: { flex: 1 } }),
            h('span', { style: S.badge(bucket.state.broken ? 'danger' : 'success') }, bucket.state.broken ? '关系已破裂' : '关系正常'),
          ),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 } },
            h('div', { style: S.col }, h('span', { style: S.label }, '好感度'), h('strong', null, `${bucket.state.affection} · ${bucket.state.affectionLabel}`), h('span', { style: S.hint }, bucket.state.tierText)),
            h('div', { style: S.col }, h('span', { style: S.label }, '今日情绪'), h('strong', null, `${bucket.state.emotion} · ${bucket.state.emotionLabel}`), h('span', { style: S.hint }, bucket.state.emotionText)),
            h(
              'div',
              { style: S.col },
              h('span', { style: S.label }, '最近一次分析'),
              h('strong', null, bucket.state.lastAnalysisAtText),
              h('span', { style: S.hint }, bucket.state.lastAnalysisReason || '（暂无）'),
            ),
            h('div', { style: S.col }, h('span', { style: S.label }, '长期记忆'), h('strong', null, `${bucket.memories.length} 条`), h('span', { style: S.hint }, `注入上限 20 条 / 1000 字`)),
          ),
          h('hr', { style: S.hr }),
          h(
            'div',
            { style: S.row },
            Btn({ kind: 'ghost', disabled: busy, onClick: () => run('state.affection', { bucketId: bucket.id, delta: 1 }), children: '好感 +1' }),
            Btn({ kind: 'ghost', disabled: busy, onClick: () => run('state.affection', { bucketId: bucket.id, delta: -1 }), children: '好感 -1' }),
            Btn({ kind: 'ghost', disabled: busy, onClick: () => run('state.emotion', { bucketId: bucket.id, delta: 1 }), children: '情绪 +1' }),
            Btn({ kind: 'ghost', disabled: busy, onClick: () => run('state.emotion', { bucketId: bucket.id, delta: -1 }), children: '情绪 -1' }),
            Btn({
              kind: 'danger',
              disabled: busy || !bucket.state.broken,
              onClick: () => run('state.healBroken', { bucketId: bucket.id }),
              children: '解除破裂',
            }),
          ),
          h(
            'p',
            { style: S.hint },
            '好感范围 -1…5；空闲分析在普通对话里最多推到 3（亲密），4（相恋）只在出现表白或确认关系时进入，5（热恋）还要求明确的热恋表达。只有 -1 时继续 -1 才会进入「已破裂」。破裂后第一次 +1 仅解除破裂（好感仍为 -1），再一次 +1 才回到 0。',
          ),
          h(
            'p',
            { style: S.hint },
            '上面的「好感 +1」是手动操作，可以直接越过 3 档（用来调状态或测试 4/5 档）；空闲分析不会这样跳。',
          ),
        ),
        h(
          'div',
          { style: S.panel },
          h('h4', { style: S.panelTitle }, '初始状态与情绪分布'),
          h(
            'p',
            { style: S.hint },
            '这些是当前人设（或「默认」那一组）的起点，同一张卡的所有用户共享。初始好感只在新用户或新卡首次聊天时使用；情绪分布用于每日重掷。已经存在的状态不会被改写，当前数值仍可用上面的 ±1 手动调整。内置模板需先启用后才会出现在上方的数据桶下拉里。',
          ),
          h(
            'div',
            { style: S.row },
            h(
              Field,
              { label: '初始好感度' },
              h(
                'div',
                { style: { width: 180 } },
                h(Select, {
                  value: String(profile.initialAffection),
                  onChange: (value) => updateProfile({ initialAffection: Number(value) }),
                  options: affectionValues.map((value) => ({
                    value: String(value),
                    label: `${value} · ${(view.affectionLabels ?? {})[value] ?? ''}`,
                  })),
                }),
              ),
            ),
          ),
          h(
            Field,
            {
              label: '每日情绪分布（四个 0–100 的相对权重，自动归一）',
              hint: `${emotionLabels[0] ?? '疲惫'} / ${emotionLabels[1] ?? '低落'} / ${emotionLabels[2] ?? '平常'} / ${
                emotionLabels[3] ?? '高涨'
              }；不用凑满 100，至少一个大于 0。`,
            },
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(90px, 1fr))', gap: 8 } },
              emotionValues.map((value) =>
                h(
                  'div',
                  { key: value, style: S.col },
                  h('span', { style: S.label }, `${value} · ${emotionLabels[value] ?? ''}`),
                  h(Input, {
                    type: 'number',
                    value: profile.emotionWeights?.[value] ?? 0,
                    onChange: (raw) => {
                      const weights = [...(profile.emotionWeights ?? [])]
                      weights[value] = Number(raw)
                      updateProfile({ emotionWeights: weights })
                    },
                  }),
                ),
              ),
            ),
          ),
          h(
            'div',
            { style: S.row },
            Btn({
              kind: 'primary',
              disabled: busy,
              onClick: () =>
                void run('card.setProfile', {
                  cardId: bucket.cardId,
                  initialAffection: profile.initialAffection,
                  emotionWeights: profile.emotionWeights,
                }),
              children: '保存初始状态',
            }),
            Btn({
              kind: 'ghost',
              disabled: busy,
              onClick: () => void run('card.resetProfile', { cardId: bucket.cardId }),
              children: '恢复默认',
            }),
            h(
              'span',
              { style: S.hint },
              `全局默认：初始好感 ${view.initialAffection ?? 1} · 情绪 ${(
                view.defaultEmotionWeights ?? [10, 30, 40, 20]
              ).join(' / ')}`,
            ),
          ),
        ),
        h(
          'div',
          { style: S.panel },
          h('h4', { style: S.panelTitle }, '好感档位文案'),
          h(
            'p',
            { style: S.hint },
            bucket.isTemplate
              ? '这张卡是内置模板：七段文字会随当前状态进入运行时上下文；改动只保存为覆盖值，点「恢复默认」会回到模板自带的写法。'
              : '这七段文字会随当前状态进入运行时上下文，控制该档位的距离与语气；它属于这张人设卡，所有用户共享同一份。改动下一次请求即生效。',
          ),
          tiers
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                tierKeys.map((key) =>
                  h(
                    'div',
                    { key, style: S.col },
                    h('span', { style: S.label }, `好感 ${key}`),
                    h(TextArea, { value: tiers[key], onChange: (value) => setTiers({ ...tiers, [key]: value }), rows: 2 }),
                  ),
                ),
                h(
                  'div',
                  { style: S.row },
                  Btn({ kind: 'primary', disabled: busy, onClick: () => run('state.setTiers', { cardId: bucket.cardId, tiers }), children: '保存档位文案' }),
                  Btn({ kind: 'ghost', disabled: busy, onClick: () => run('state.resetTiers', { cardId: bucket.cardId }), children: '恢复默认' }),
                ),
              )
            : null,
        ),
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '长期记忆'),
            h('div', { style: { flex: 1 } }),
            Btn({
              kind: 'danger',
              disabled: busy || bucket.memories.length === 0,
              onClick: () => {
                if (!window.confirm(`清空「${bucket.name}」的全部长期记忆？`)) return
                void run('memory.clear', { bucketId: bucket.id })
              },
              children: '清空',
            }),
          ),
          bucket.memories.length === 0
            ? h('p', { style: S.hint }, '暂无记忆。')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 260, overflow: 'auto' } },
                [...bucket.memories].reverse().map((memory) =>
                  h(
                    'div',
                    { key: memory.id, style: { ...S.row, alignItems: 'flex-start', gap: 6 } },
                    h('span', { style: { ...S.hint, minWidth: 92 } }, memory.createdAtText),
                    h(
                      'span',
                      { style: { flex: 1 } },
                      memory.content,
                      memory.mergedFrom > 1 ? h('span', { style: { ...S.hint, marginLeft: 6 } }, `（合并 ${memory.mergedFrom} 条）`) : null,
                    ),
                    Btn({ kind: 'link', onClick: () => run('memory.delete', { bucketId: bucket.id, id: memory.id }), children: '删除' }),
                  ),
                ),
              ),
        ),
        h(MemoryReviewPanel, { view, bucket, run, busy }),
        h(
          'div',
          { style: S.panel },
          h('h4', { style: S.panelTitle }, '分析日志'),
          h('p', { style: S.hint }, '最近 20 条，只读。'),
          bucket.logs.length === 0
            ? h('p', { style: S.hint }, '暂无日志。')
            : h(
                'table',
                { style: S.table },
                h('thead', null, h('tr', null, ['时间', '结果', '缘由', '记忆'].map((title) => h('th', { key: title, style: S.th }, title)))),
                h(
                  'tbody',
                  null,
                  bucket.logs.map((log, index) =>
                    h(
                      'tr',
                      { key: `${log.at}-${index}` },
                      h('td', { style: S.td }, log.atText),
                      h('td', { style: S.td }, log.ok === false ? h('span', { style: { color: C.danger } }, '未生效') : log.summary),
                      h('td', { style: S.td }, log.reason || '—'),
                      h('td', { style: S.td }, log.memoryAdded ? `+${log.memoryAdded}` : '—'),
                    ),
                  ),
                ),
              ),
        ),
      )
    }

    /**
     * 记忆复盘面板：自动触发进度 + 最近一次结果 + 手动「立即复盘」。
     *
     * 复盘是独立的模型请求，只带记忆列表（不带对话原文）；失败会退避重试，
     * 这里如实显示原因，不把「没生效」伪装成成功。
     */
    function MemoryReviewPanel({ view, bucket, run, busy }) {
      const review = bucket.review ?? {}
      const threshold = review.threshold ?? view.reviewThreshold ?? 50
      const since = review.sinceReview ?? 0
      const pending = review.pending === true
      const hasHistory = (review.lastReviewAt ?? 0) > 0
      const status = !hasHistory
        ? `尚未复盘：已积累 ${since} / ${threshold} 条新记忆。`
        : `最近一次 ${review.lastReviewAtText}：${review.lastBefore} → ${review.lastAfter} 条；删除 ${review.lastDropped} 条、合并 ${review.lastMerged} 组（压缩掉 ${review.lastCompressed} 条）。`
      return h(
        'div',
        { style: S.panel },
        h(
          'div',
          { style: S.row },
          h('h4', { style: S.panelTitle }, '记忆复盘'),
          h('div', { style: { flex: 1 } }),
          h('span', { style: S.badge(pending ? 'danger' : undefined) }, pending ? '待复盘' : `已积累 ${since} / ${threshold}`),
        ),
        h(
          'p',
          { style: S.hint },
          '每新增 50 条长期记忆自动复盘一次：留下长期有用、令人印象深刻的内容；压缩重复与啰嗦的条目；删除临时行为与平淡小事。复盘只把记忆列表发给模型，不带对话原文。',
        ),
        h('p', { style: S.hint }, status),
        review.lastReviewOk === false && review.lastReviewReason
          ? h('p', { style: S.error }, `上次复盘未生效：${review.lastReviewReason}`)
          : null,
        review.nextAttemptAtText ? h('p', { style: S.hint }, `失败后会退避到 ${review.nextAttemptAtText} 再自动重试。`) : null,
        h(
          'div',
          { style: S.row },
          Btn({
            kind: 'primary',
            disabled: busy || bucket.memories.length === 0,
            onClick: () => {
              // 复盘一次最多移除 80%：大桶手动触发前确认一次，避免误点后删掉太多。
              if (
                bucket.memories.length > 20 &&
                !window.confirm(
                  `即将复盘 ${bucket.memories.length} 条记忆：模型可能删除最多 80%，且清单里没有「撤销」。确定继续？`,
                )
              ) {
                return
              }
              void run('memory.review', { bucketId: bucket.id })
            },
            children: '立即复盘',
          }),
          h(
            'span',
            { style: S.hint },
            `成功 ${review.reviewCount ?? 0} 次${review.failCount ? ` · 失败 ${review.failCount} 次` : ''}`,
          ),
        ),
      )
    }

    // ── 回复（沉默） ────────────────────────────────────────────────────────
    function ReplyTab({ view, run }) {
      const reply = view.reply ?? {}
      const bucket = reply.activeBucket ?? {}
      const enabled = reply.silenceEnabled === true
      const escalated = bucket.escalated === true
      const threshold = reply.threshold ?? 1
      const statusText = !enabled
        ? '当前已关闭：提示词里不会出现任何沉默规则，和 0.2.0 完全一样。'
        : escalated
          ? `好感 ${bucket.affection} + 今日情绪 ${bucket.emotion} = ${bucket.score}，不高于 ${threshold}：沉默是默认选择，每一轮另有约 ${bucket.probabilityPct}% 的概率被额外要求「不想接这句话」。`
          : `好感 ${bucket.affection} + 今日情绪 ${bucket.emotion} = ${bucket.score}，高于 ${threshold}：只走基础规则（话没说完、或对方素质差时可以只回一个空格）。`

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '沉默'),
            h('div', { style: { flex: 1 } }),
            h(Switch, {
              checked: enabled,
              onChange: (value) => run('reply.set', { silenceEnabled: value }),
              label: '允许对方不回复（推荐勾选）',
            }),
          ),
          h(
            'p',
            { style: S.hint },
            '勾选后，提示词里会多一条「可以不回」的规则：话没说完、敷衍的招呼、挑衅之类的消息，它可能只输出一个半角空格（U+0020）就结束这一轮 —— 聊天窗口里不会出现任何消息。',
          ),
          h('p', { style: S.hint }, '取消勾选则提示词里一个字都不加。'),
          h(
            'p',
            { style: S.hint },
            '低档时每一轮都会重掷骰子，命中与否只改运行时上下文（不再每轮重写系统提示词）：系统提示词前缀不再整段失效，但运行时上下文快照仍可能影响速度与费用，不影响回复内容。',
          ),
        ),
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '当前倾向'),
            h(
              'span',
              { style: S.badge(escalated && enabled ? 'danger' : 'success') },
              escalated && enabled ? `沉默倾向：提高（约 ${bucket.probabilityPct}%）` : '沉默倾向：只走基础规则',
            ),
            h('div', { style: { flex: 1 } }),
            h('span', { style: S.badge() }, `数据桶：${bucket.name ?? '默认'}`),
          ),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },
            h('div', { style: S.col }, h('span', { style: S.label }, '好感度'), h('strong', null, `${bucket.affection} · ${bucket.affectionLabel ?? ''}`)),
            h('div', { style: S.col }, h('span', { style: S.label }, '今日情绪'), h('strong', null, `${bucket.emotion} · ${bucket.emotionLabel ?? ''}`)),
            h('div', { style: S.col }, h('span', { style: S.label }, '合计（好感 + 情绪）'), h('strong', null, String(bucket.score ?? '—'))),
            h('div', { style: S.col }, h('span', { style: S.label }, '本轮额外沉默概率'), h('strong', null, `${bucket.probabilityPct ?? 0}%`)),
          ),
          h('p', { style: S.hint }, statusText),
          h(
            'p',
            { style: S.hint },
            '概率只在「好感 + 情绪 ≤ 1」时生效：疏远 + 疲惫 80%、疏远 + 低落 70%、疏远 + 平常 45%、中立 + 疲惫 30%、中立 + 低落 20%；关系破裂再 +15%。合计更高时不掷骰，只按基础规则走。',
          ),
          h(
            'p',
            { style: S.hint },
            '这一档里被点名的场景（话没说完、敷衍的招呼、挑衅…）本来就更倾向不回；上面的概率是每轮额外再推一把的机会。',
          ),
        ),
      )
    }

    // ── 表情包 ──────────────────────────────────────────────────────────────
    function StickerTab({ view, run, busy }) {
      const sticker = view.sticker ?? {}
      const [dir, setDir] = useState(sticker.dir ?? '')
      useEffect(() => {
        setDir(sticker.dir ?? '')
      }, [sticker.dir])
      const enabled = sticker.enabled === true
      const names = sticker.names ?? []
      const count = sticker.count ?? 0
      const statusTone = !enabled ? undefined : !sticker.ok ? 'danger' : count > 0 ? 'success' : undefined
      const statusText = !enabled
        ? sticker.ok && count > 0
          ? `未启用（已找到 ${count} 张）`
          : '未启用'
        : !sticker.ok
          ? `不可用：${sticker.error ?? '还没有设置文件夹'}`
          : count > 0
            ? `可读取：${count} 张`
            : '可读取：0 张'

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '表情包'),
            h('div', { style: { flex: 1 } }),
            h(Switch, {
              checked: enabled,
              onChange: (value) => run('sticker.set', { enabled: value }),
              label: '启用表情包',
            }),
          ),
          h(
            'p',
            { style: S.hint },
            '自己准备一批表情包图片放进一个文件夹，把文件夹路径填在下面即可。插件只读这个目录：不联网、不上传，模型从文件名里挑一张，再通过 QQ 的发送工具发出去。路径可以在工作区外 —— 读目录的是宿主插件本身，不经过 agent 的 bash / 文件工具，`workspace-write` 不会挡它。',
          ),
          h(
            Field,
            {
              label: '文件夹路径',
              hint: '填绝对路径（Windows 例：D:\\stickers\\小满；Linux 例：/home/me/stickers）。最多下探 2 层子目录。',
            },
            h(
              'div',
              { style: S.row },
              h(Input, {
                value: dir,
                onChange: setDir,
                placeholder: '例如 D:\\stickers\\小满',
                style: { flex: 1, minWidth: 220 },
              }),
              Btn({ kind: 'primary', disabled: busy, onClick: () => run('sticker.set', { dir }), children: '保存路径' }),
            ),
          ),
          h(
            'div',
            { style: S.row },
            h('span', { style: S.badge(statusTone) }, statusText),
            h('span', { style: S.badge() }, `支持 ${(sticker.formats ?? []).join(' / ')}`),
            h('span', { style: S.badge() }, '联网获取：未开启'),
            h('div', { style: { flex: 1 } }),
            Btn({ kind: 'ghost', disabled: busy, onClick: () => run('noop'), children: '重新扫描' }),
          ),
          h('p', { style: S.hint }, `单目录最多收录 ${sticker.maxFiles ?? 200} 张；提示词里最多列出前 ${sticker.promptMax ?? 60} 张。`),
          names.length === 0
            ? h('p', { style: S.hint }, sticker.ok ? '这个文件夹里还没有支持格式的图片。' : '填一个存在的文件夹，保存后这里会列出文件名。')
            : h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 220, overflow: 'auto' } },
                names.map((name) => h('span', { key: name, style: S.badge() }, name)),
              ),
          sticker.truncated
            ? h('p', { style: S.hint }, `这里只显示前 ${names.length} 张；优先用提示词里列出的那些。`)
            : null,
          h(
            'p',
            { style: S.hint },
            '文件名就是模型看到的标签，建议用「开心」「委屈」「晚安」这类直观命名。本版只支持本地文件夹，暂不联网获取表情包。',
          ),
        ),
      )
    }

    // ── 语音 ────────────────────────────────────────────────────────────────
    /** 解释器 → 语言类别（只用于选项显示与模板选择）。 */
    function interpreterKindOf(interpreter) {
      const base =
        String(interpreter ?? '')
          .trim()
          .replace(/^["']|["']$/g, '')
          .split(/[\\/]/)
          .pop()
          ?.toLowerCase() ?? ''
      if (/^python(\d+(\.\d+)?)?(\.exe)?$/.test(base) || /^py(\.exe)?$/.test(base)) return 'python'
      if (/^node(js)?(\.exe)?$/.test(base)) return 'node'
      if (/^(bash|sh)(\.exe)?$/.test(base)) return 'bash'
      return 'other'
    }

    function scriptExtOf(interpreter) {
      const kind = interpreterKindOf(interpreter)
      if (kind === 'python') return 'py'
      if (kind === 'node') return 'mjs'
      if (kind === 'bash') return 'sh'
      return 'txt'
    }

    /** 厂商 → 设置页草稿（JSON / 脚本两套字段放在一起，切换类型不丢内容）。 */
    function vendorDraftOf(vendor, voice) {
      return {
        id: vendor?.id ?? '',
        kind: vendor?.kind === 'script' ? 'script' : 'json',
        name: vendor?.name ?? '',
        json: vendor?.json ?? '',
        voiceName: vendor?.voiceName ?? '',
        interpreter: vendor?.script?.interpreter ?? '',
        timeoutSec: Math.max(
          1,
          Math.round((vendor?.script?.timeoutMs ?? voice?.scriptTimeout?.defaultMs ?? 60000) / 1000),
        ),
        code: vendor?.script?.code ?? '',
      }
    }

    function VoiceTab({ view, run, busy }) {
      const voice = view.voice
      const [voiceName, setVoiceName] = useState(voice.voiceName ?? '')
      const [keyDraft, setKeyDraft] = useState({})
      const [testText, setTestText] = useState('你好呀，今天过得怎么样？')
      const [audioUrl, setAudioUrl] = useState('')
      const [refFile, setRefFile] = useState(null)
      const fileRef = useRef(null)
      const allowed = voice.scriptsForMode?.[voice.mode === 'clone' ? 'clone' : 'default'] ?? []
      const script = (voice.scripts ?? []).find((entry) => entry.id === voice.script) ?? voice.scripts?.[0]
      const cloneMode = voice.mode === 'clone'
      const showVoiceName = true
      const vendors = voice.vendors ?? []
      // 自定义厂商是一个列表：当前选中的脚本对应哪一家，就从这里取。
      const isVendor = script?.protocol === 'vendor'
      const currentVendor = vendors.find((entry) => entry.id === script?.vendorId)
      const [vendorDraft, setVendorDraft] = useState(vendorDraftOf(currentVendor, voice))
      const [probe, setProbe] = useState(null)
      const [testError, setTestError] = useState('')
      const [importPath, setImportPath] = useState('')
      const draftKind = vendorDraft.kind === 'script' ? 'script' : 'json'
      const interpreters = voice.interpreters ?? []
      const knownInterpreter = interpreters.find(
        (entry) => entry.path === vendorDraft.interpreter || entry.name === vendorDraft.interpreter,
      )
      const draftScriptPath =
        currentVendor?.scriptPath && currentVendor.interpreter === vendorDraft.interpreter
          ? currentVendor.scriptPath
          : `${view.dataDir}/scripts/${vendorDraft.id}.${scriptExtOf(vendorDraft.interpreter)}`
      useEffect(() => {
        setVoiceName(voice.voiceName ?? '')
      }, [voice.voiceName, voice.script, voice.mode])
      // 只在切换厂商时同步草稿：保存失败（比如 JSON 语法写错）后刷新不能把正在编辑的内容冲掉。
      useEffect(() => {
        const next = (view.voice.vendors ?? []).find((entry) => entry.id === script?.vendorId)
        setVendorDraft(vendorDraftOf(next, view.voice))
        setProbe(null)
        setTestError('')
      }, [script?.vendorId])
      // 参考音频只有一个声音样本，不分厂商；换厂商时不用重新上传。
      const refAudio = voice.refAudio

      const defaultInterpreter = () =>
        vendorDraft.interpreter ||
        (interpreters.find((entry) => entry.kind === 'python') ?? interpreters.find((entry) => entry.kind === 'node'))?.path ||
        'python3'

      const templateFor = (interpreter, selfTest = false) => {
        const kind = interpreterKindOf(interpreter) === 'node' ? 'node' : 'python'
        const templates = voice.scriptTemplates ?? {}
        if (selfTest) return (kind === 'node' ? templates.nodeSelfTest : templates.pythonSelfTest) ?? ''
        return (kind === 'node' ? templates.node : templates.python) ?? ''
      }

      const scriptPayloadOf = (draft) => {
        const minMs = voice.scriptTimeout?.minMs ?? 5000
        const maxMs = voice.scriptTimeout?.maxMs ?? 180000
        const rawSeconds = String(draft.timeoutSec ?? '').trim()
        const seconds = rawSeconds === '' ? Number.NaN : Number(rawSeconds)
        const timeoutMs = Number.isFinite(seconds)
          ? Math.min(maxMs, Math.max(minMs, Math.round(seconds * 1000)))
          : (voice.scriptTimeout?.defaultMs ?? 60000)
        return {
          interpreter: String(draft.interpreter ?? '').trim(),
          timeoutMs,
          code: draft.code ?? '',
        }
      }

      const vendorPayloadOf = (draft) => {
        const payload = {
          id: draft.id,
          kind: draft.kind,
          name: draft.name ?? '',
          voiceName: draft.voiceName ?? '',
        }
        if (draft.kind === 'script') payload.script = scriptPayloadOf(draft)
        else payload.json = draft.json ?? ''
        return payload
      }

      const saveVendor = () => run('voice.vendor.update', vendorPayloadOf(vendorDraft))

      const switchKind = (kind) => {
        if (kind === vendorDraft.kind) return
        const next = { ...vendorDraft, kind }
        if (kind === 'script') {
          if (!next.interpreter) next.interpreter = defaultInterpreter()
          if (!next.code.trim()) next.code = templateFor(next.interpreter)
        }
        setVendorDraft(next)
        setProbe(null)
        if (currentVendor) void run('voice.vendor.update', vendorPayloadOf(next))
      }

      const fillTemplate = (selfTest) => {
        const interpreter = defaultInterpreter()
        setVendorDraft({ ...vendorDraft, interpreter, code: templateFor(interpreter, selfTest) })
      }

      const probeVendor = async () => {
        setProbe(null)
        const result = await run('voice.vendor.probe', {
          id: vendorDraft.id,
          interpreter: vendorDraft.interpreter.trim(),
        })
        setProbe(result?.ok ? result.value : { error: result?.message ?? '检测失败' })
      }

      const importScript = async () => {
        const pathText = importPath.trim()
        if (!pathText) return
        const result = await run('voice.vendor.import', { id: vendorDraft.id, path: pathText })
        if (!result?.ok) return
        setVendorDraft({
          ...vendorDraft,
          code: result.value.code,
          interpreter: result.value.interpreter || vendorDraft.interpreter,
        })
        setImportPath('')
      }

      const upload = async () => {
        if (!refFile) return
        const reader = new FileReader()
        reader.onload = async () => {
          const data = String(reader.result ?? '')
          const result = await post('upload', { name: refFile.name, mime: refFile.type, data })
          setRefFile(null)
          if (fileRef.current) fileRef.current.value = ''
          await run('noop', undefined, result)
        }
        reader.readAsDataURL(refFile)
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '语音'),
            h('div', { style: { flex: 1 } }),
            h(Switch, { checked: voice.enabled, onChange: (enabled) => run('voice.set', { enabled }), label: '启用语音' }),
          ),
          h('p', { style: S.hint }, '总开关关闭时不会加载任何 TTS，模型也看不到语音工具。'),
          voice.enabled
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                h(
                  'div',
                  { style: S.row },
                  h('span', { style: S.label }, '模式：'),
                  h(
                    'label',
                    { style: { ...S.row, gap: 4, cursor: 'pointer' } },
                    h('input', { type: 'radio', name: 'dsh-cm-voice-mode', checked: !cloneMode, onChange: () => run('voice.set', { mode: 'default' }) }),
                    h('span', null, '默认音色'),
                  ),
                  h(
                    'label',
                    { style: { ...S.row, gap: 4, cursor: 'pointer' } },
                    h('input', { type: 'radio', name: 'dsh-cm-voice-mode', checked: cloneMode, onChange: () => run('voice.set', { mode: 'clone' }) }),
                    h('span', null, '克隆语音'),
                  ),
                ),
                h(
                  Field,
                  { label: '语音脚本', hint: script?.hint },
                  h(
                    'div',
                    { style: S.row },
                    h(
                      'div',
                      { style: { flex: 1, minWidth: 200 } },
                      h(Select, {
                        value: voice.script,
                        onChange: (value) => run('voice.set', { script: value }),
                        options: (voice.scripts ?? [])
                          .filter((entry) => allowed.includes(entry.id))
                          .map((entry) => ({
                            value: entry.id,
                            label:
                              entry.protocol === 'vendor'
                                ? `${entry.scriptKind === 'script' ? '脚本' : 'JSON'} · ${entry.label}`
                                : entry.label,
                          })),
                      }),
                    ),
                    cloneMode
                      ? null
                      : h(
                          'div',
                          { style: S.row },
                          Btn({
                            kind: 'ghost',
                            disabled: busy || vendors.length >= (voice.vendorsMax ?? 12),
                            title: '默认给脚本模板；没装 Python 时自动选 Node',
                            onClick: () => void run('voice.vendor.create', { kind: 'script' }),
                            children: '＋ 新建脚本厂商',
                          }),
                          Btn({
                            kind: 'ghost',
                            disabled: busy || vendors.length >= (voice.vendorsMax ?? 12),
                            title: '只适合一次 HTTP 请求的简单接口',
                            onClick: () => void run('voice.vendor.create', { kind: 'json' }),
                            children: '＋ JSON 模板',
                          }),
                        ),
                  ),
                ),
                showVoiceName
                  ? h(
                      Field,
                      {
                        label: '音色名称',
                        // 提示语只留一份：脚本下拉框那边不再重复这句，正文这里直接挂官方文档外链。
                        hint: isVendor
                          ? draftKind === 'script'
                            ? '选填。脚本会从 stdin 的 voice 字段收到它，具体怎么用由脚本决定。'
                            : '选填。留空就用 JSON 里写死的音色；填了就替换模板里的 {{voice}}（那一整条键会变成这个值）。'
                          : h(
                              'span',
                              null,
                              '音色名称请参考对应厂商官方文档填写',
                              script?.voiceDocs
                                ? h(
                                    'span',
                                    null,
                                    ' · ',
                                    h(
                                      'a',
                                      {
                                        className: 'dsh-cm-doc',
                                        href: script.voiceDocs,
                                        target: '_blank',
                                        rel: 'noopener noreferrer',
                                        style: S.docLink,
                                        title: '打开厂商官方音色文档',
                                      },
                                      '官方音色文档 ↗',
                                    ),
                                  )
                                : null,
                            ),
                      },
                      h(
                        'div',
                        { style: S.row },
                        h(Input, {
                          value: isVendor ? vendorDraft.voiceName : voiceName,
                          onChange: isVendor
                            ? (value) => setVendorDraft({ ...vendorDraft, voiceName: value })
                            : setVoiceName,
                          placeholder: script?.voiceExample || '按厂商文档填写',
                        }),
                        Btn({
                          kind: 'primary',
                          disabled: busy,
                          onClick: () =>
                            isVendor
                              ? run('voice.vendor.update', { id: vendorDraft.id, voiceName: vendorDraft.voiceName })
                              : run('voice.set', { voiceName }),
                          children: '保存',
                        }),
                      ),
                    )
                  : null,
                h(
                  Field,
                  {
                    label: '默认语气',
                    hint: '模型每次合成还能用 tone 参数从预置里挑一个覆盖它；这里只是没指定时的默认值。',
                  },
                  h(Select, {
                    value: voice.toneDefault ?? 'chat',
                    onChange: (value) => run('voice.set', { toneDefault: value }),
                    options: (voice.tones ?? []).map((tone) => ({ value: tone.id, label: tone.label })),
                  }),
                ),
                script?.supportsTone === false
                  ? h('p', { style: S.hint }, '当前脚本的协议没有风格指令字段，语气设置对它不生效。')
                  : null,
                cloneMode
                  ? h(
                      'div',
                      { style: S.col },
                      h('span', { style: S.label }, '参考音频'),
                      h(
                        'p',
                        { style: S.hint },
                        `支持 ${(script?.refFormats ?? voice.refAudioFormats ?? []).join(' / ')}，单文件不超过 10MB，建议 3–15 秒、单人、无背景音的干声。`,
                      ),
                      h(
                        'div',
                        { style: S.row },
                        // 原生 file 控件在深色主题里就是一块白底按钮，这里藏起来用自绘按钮触发。
                        h('input', {
                          ref: fileRef,
                          type: 'file',
                          accept: (script?.refFormats ?? voice.refAudioFormats ?? ['wav']).map((ext) => `.${ext}`).join(','),
                          onChange: (event) => setRefFile(event.target.files?.[0] ?? null),
                          style: { display: 'none' },
                        }),
                        Btn({
                          kind: 'ghost',
                          disabled: busy,
                          onClick: () => fileRef.current?.click(),
                          children: refFile ? `已选择：${refFile.name}` : '选择音频文件',
                        }),
                        Btn({ kind: 'primary', disabled: busy || !refFile, onClick: () => void upload(), children: '上传' }),
                        refAudio
                          ? h(
                              'span',
                              { style: S.badge('success') },
                              `已上传：${refAudio.name}（${Math.round((refAudio.bytes ?? 0) / 1024)}KB · ${refAudio.updatedAtText}）`,
                            )
                          : h('span', { style: S.badge() }, '未上传'),
                        refAudio
                          ? Btn({ kind: 'danger', onClick: () => run('voice.refAudio.clear', {}), children: '移除' })
                          : null,
                      ),
                    )
                  : null,
                h(
                  Field,
                  {
                    label: `API-KEY（${script?.label ?? ''}）`,
                    hint:
                      isVendor && draftKind === 'script'
                        ? `存储在 DSH 凭据中心（ref: ${script?.keyRef ?? ''}）。脚本从 stdin 的 apiKey 字段收到它；不需要 key 的厂商可以留空。`
                        : `存储在 DSH 凭据中心（ref: ${script?.keyRef ?? ''}），不会出现在配置文件里。${
                            (script?.keyFallbacks ?? []).length
                              ? `未填写时也会尝试已有的 ${script.keyFallbacks.join(' / ')}。`
                              : ''
                          }`,
                  },
                  h(
                    'div',
                    { style: S.row },
                    h(Input, {
                      type: 'password',
                      value: keyDraft[voice.script] ?? '',
                      onChange: (value) => setKeyDraft({ ...keyDraft, [voice.script]: value }),
                      placeholder: script?.hasKey ? '已配置，如需更换请输入新值' : '未配置',
                    }),
                    Btn({
                      kind: 'primary',
                      disabled: busy,
                      onClick: async () => {
                        const result = await run('voice.key.set', { scriptId: voice.script, value: keyDraft[voice.script] ?? '' })
                        if (result?.ok) setKeyDraft({ ...keyDraft, [voice.script]: '' })
                      },
                      children: '保存',
                    }),
                    Btn({
                      kind: 'danger',
                      disabled: busy,
                      onClick: () => run('voice.key.clear', { scriptId: voice.script }),
                      children: '清除',
                    }),
                    h('span', { style: S.badge(script?.hasKey ? 'success' : 'danger') }, script?.hasKey ? '已配置' : '未配置'),
                  ),
                ),
                isVendor
                  ? h(
                      'div',
                      { style: { ...S.panel, background: C.bg2, padding: 10, gap: 8 } },
                      h(
                        'div',
                        { style: S.row },
                        h('h5', { style: S.panelTitle }, `自定义厂商 · ${script?.label ?? ''}`),
                        h('span', { style: S.badge() }, draftKind === 'script' ? '脚本适配器' : 'JSON 模板'),
                        h('div', { style: { flex: 1 } }),
                        currentVendor
                          ? h(
                              'span',
                              { style: S.badge() },
                              draftKind === 'script'
                                ? `${(vendorDraft.code ?? '').length} / ${voice.scriptCodeMax ?? 65536} 字符`
                                : `${(vendorDraft.json ?? '').length} / ${voice.vendorJsonMax ?? 20000} 字符`,
                            )
                          : h('span', { style: S.badge('danger') }, '已删除'),
                      ),
                      h(
                        'div',
                        { style: S.row },
                        h('span', { style: S.label }, '接入方式：'),
                        Btn({
                          kind: draftKind === 'script' ? 'primary' : 'ghost',
                          disabled: busy || !currentVendor,
                          onClick: () => switchKind('script'),
                          children: '脚本（推荐）',
                        }),
                        Btn({
                          kind: draftKind === 'json' ? 'primary' : 'ghost',
                          disabled: busy || !currentVendor,
                          onClick: () => switchKind('json'),
                          children: 'JSON 模板',
                        }),
                        h(
                          'span',
                          { style: S.hint },
                          draftKind === 'script' ? '签名 / 轮询 / SDK 都能写' : '只适合一次 HTTP 请求',
                        ),
                      ),
                      ...(draftKind === 'script'
                        ? [
                            h(
                              Field,
                              { label: '厂商名称', hint: '只用于设置页显示，可以留空（留空时显示解释器名）。' },
                              h(Input, {
                                value: vendorDraft.name,
                                onChange: (value) => setVendorDraft({ ...vendorDraft, name: value }),
                                placeholder: '例如 腾讯云 / 本机 GPT-SoVITS',
                              }),
                            ),
                            h(
                              Field,
                              {
                                label: '解释器',
                                hint:
                                  '命令名或绝对路径。用哪个 Python / Node，就要在那个环境里装好厂商 SDK；' +
                                  'WSL 里运行 DSH 时不要填 Windows 的 python.exe（它读不了 /home 路径）。',
                              },
                              h(Input, {
                                value: vendorDraft.interpreter,
                                onChange: (value) => setVendorDraft({ ...vendorDraft, interpreter: value }),
                                placeholder: '/usr/bin/python3 或 node',
                              }),
                              h(
                                'div',
                                { style: S.row },
                                h('span', { style: S.label }, '已检测：'),
                                interpreters.length
                                  ? interpreters.map((entry) =>
                                      h(
                                        'button',
                                        {
                                          key: entry.path,
                                          type: 'button',
                                          title: entry.path,
                                          style: { ...S.badge(), cursor: 'pointer', background: 'transparent' },
                                          onClick: () => setVendorDraft({ ...vendorDraft, interpreter: entry.path }),
                                        },
                                        entry.name,
                                      ),
                                    )
                                  : h('span', { style: S.hint }, '没检测到解释器，可以手填绝对路径。'),
                              ),
                              knownInterpreter
                                ? h('p', { style: S.hint }, `已找到：${knownInterpreter.path}`)
                                : currentVendor?.interpreterFound && currentVendor.interpreter === vendorDraft.interpreter
                                  ? h('p', { style: S.hint }, `已找到：${currentVendor.resolvedInterpreter}`)
                                  : vendorDraft.interpreter
                                    ? h(
                                        'p',
                                        { style: S.hint },
                                        '点「检测环境」确认；如果这个解释器没装，可以点上面的 node 徽标切到 Node，再点「填入示例」换成 Node 代码。',
                                      )
                                    : h('p', { style: S.hint }, '还没填解释器；点上面的徽标选一个，或手填绝对路径。'),
                            ),
                            h(
                              'div',
                              { style: S.row },
                              h(
                                Field,
                                { label: '超时（秒）' },
                                h(Input, {
                                  type: 'number',
                                  value: String(vendorDraft.timeoutSec),
                                  onChange: (value) => setVendorDraft({ ...vendorDraft, timeoutSec: value }),
                                  style: { width: 90, flex: '0 0 90px' },
                                }),
                              ),
                              h(
                                'span',
                                { style: { ...S.hint, flex: 1, minWidth: 220 } },
                                `默认 ${Math.round((voice.scriptTimeout?.defaultMs ?? 60000) / 1000)} 秒，范围 ${Math.round(
                                  (voice.scriptTimeout?.minMs ?? 5000) / 1000,
                                )}–${Math.round((voice.scriptTimeout?.maxMs ?? 180000) / 1000)} 秒；多步轮询的厂商调大。`,
                              ),
                            ),
                            h(
                              Field,
                              {
                                label: '从本机文件导入',
                                hint:
                                  '只读取一次，导入后仍要点「保存脚本」；按扩展名自动换解释器（.py → Python，.mjs/.js → Node，.sh → Bash）。Node 统一按 ESM 运行。',
                              },
                              h(
                                'div',
                                { style: S.row },
                                h(Input, {
                                  value: importPath,
                                  onChange: setImportPath,
                                  placeholder: '/home/me/tts_adapter.py',
                                  style: { flex: 1, minWidth: 240 },
                                }),
                                Btn({
                                  kind: 'ghost',
                                  disabled: busy || !currentVendor || !importPath.trim(),
                                  onClick: () => void importScript(),
                                  children: '导入',
                                }),
                              ),
                            ),
                            h(
                              Field,
                              {
                                label: '脚本代码',
                                hint: `保存后镜像到 ${draftScriptPath}（只用于查看/本地调试；运行时用这里保存的代码）。`,
                              },
                              h(TextArea, {
                                value: vendorDraft.code,
                                onChange: (value) => setVendorDraft({ ...vendorDraft, code: value }),
                                placeholder: '# 点「填入示例」或「填入自检」',
                                rows: 18,
                                style: {
                                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                  fontSize: 12,
                                  lineHeight: 1.5,
                                },
                              }),
                            ),
                            h(
                              'div',
                              { style: S.row },
                              Btn({
                                kind: 'primary',
                                disabled: busy || !currentVendor,
                                onClick: () => void saveVendor(),
                                children: '保存脚本',
                              }),
                              Btn({
                                kind: 'ghost',
                                disabled: busy || !currentVendor,
                                onClick: () => fillTemplate(false),
                                children: '填入示例',
                              }),
                              Btn({
                                kind: 'ghost',
                                disabled: busy || !currentVendor,
                                onClick: () => fillTemplate(true),
                                children: '填入自检',
                              }),
                              Btn({
                                kind: 'ghost',
                                disabled: busy || !currentVendor,
                                onClick: () => void probeVendor(),
                                children: '检测环境',
                              }),
                              Btn({
                                kind: 'danger',
                                disabled: busy || !currentVendor,
                                onClick: () => {
                                  if (!window.confirm(`删除自定义厂商「${script?.label ?? ''}」？它的脚本、镜像文件与 API-KEY 会一起清掉。`)) return
                                  void run('voice.vendor.remove', { id: vendorDraft.id })
                                },
                                children: '删除该厂商',
                              }),
                            ),
                            probe
                              ? h(
                                  'p',
                                  { style: probe.error ? S.error : S.hint },
                                  probe.error ??
                                    `解释器${probe.ok ? '可用' : '未找到'}${
                                      probe.version ? `（${probe.version}）` : ''
                                    }；脚本文件${
                                      probe.scriptExists ? `已写入（${probe.scriptBytes} 字节）` : '尚未写入，保存后生成'
                                    }${probe.resolved ? `；路径：${probe.resolved}` : ''}`,
                                )
                              : null,
                            h(
                              'p',
                              { style: S.hint },
                              'stdin 收到 {"text","voice","tone","apiKey","endpoint","model","output"}；把音频写进 output（WAV/MP3 都认），退出码 0 即成功。也可以在 stdout 返回 {"ok":true,"file":"…"} 或 {"base64":"…"} / {"url":"…"}。',
                            ),
                            h(
                              'p',
                              { style: S.hint },
                              '脚本会在 DSH 所在机器上以你的用户身份直接运行，不是沙箱；只粘贴你信任的代码。API-KEY 通过 stdin 传入，不要写死在代码里。',
                            ),
                          ]
                        : [
                            h(
                              'p',
                              { style: S.hint },
                              '上面只填音色和 API-KEY 也行，其余全部照厂商官方文档粘进下面这份 JSON：endpoint 是服务地址，body 是请求体，文本位置写成 "{{text}}"。不同厂商的字段规定差别很大；如果拼不通，就切到「脚本」把请求写进代码里。',
                            ),
                            h(TextArea, {
                              value: vendorDraft.json ?? '',
                              onChange: (value) => setVendorDraft({ ...vendorDraft, json: value }),
                              placeholder: voice.vendorExample ?? '{}',
                              rows: 16,
                            }),
                            h(
                              'div',
                              { style: S.row },
                              Btn({
                                kind: 'primary',
                                disabled: busy || !currentVendor,
                                onClick: () => void saveVendor(),
                                children: '保存 JSON',
                              }),
                              Btn({
                                kind: 'ghost',
                                disabled: busy,
                                onClick: () => setVendorDraft({ ...vendorDraft, json: voice.vendorExample ?? '' }),
                                children: '填入示例',
                              }),
                              Btn({
                                kind: 'danger',
                                disabled: busy || !currentVendor,
                                onClick: () => {
                                  if (!window.confirm(`删除自定义厂商「${script?.label ?? ''}」？它的 JSON 与 API-KEY 会一起清掉。`)) return
                                  void run('voice.vendor.remove', { id: vendorDraft.id })
                                },
                                children: '删除该厂商',
                              }),
                            ),
                            h(
                              'p',
                              { style: S.hint },
                              '可用占位符：{{text}} 要念的文本（必须有）· {{voice}} 上面的音色（留空则整条省略）· {{apiKey}} 上面的 key（写了它就关掉自动 Bearer）· {{tone}} 语气指令。',
                            ),
                          ]),
                    )
                  : null,
                h('hr', { style: S.hr }),
                h(
                  Field,
                  { label: '试听', hint: '只合成不发送，用来验证 Key 与端点是否可用。' },
                  h(
                    'div',
                    { style: S.row },
                    h(Input, { value: testText, onChange: setTestText, style: { flex: 1, minWidth: 200 } }),
                    Btn({
                      kind: 'primary',
                      disabled: busy,
                      onClick: async () => {
                        setTestError('')
                        // 自定义厂商：先存下正在编辑的 JSON / 脚本再试听，否则测的是旧配置。
                        if (isVendor && currentVendor) {
                          const saved = await saveVendor()
                          if (!saved?.ok) {
                            setTestError(saved?.message ?? '保存失败')
                            return
                          }
                        }
                        const result = await run('voice.test', { text: testText })
                        if (result?.ok) setAudioUrl(result.value.url)
                        else setTestError(result?.message ?? '合成失败')
                      },
                      children: '合成',
                    }),
                  ),
                  testError ? h('p', { style: S.error }, testError) : null,
                  audioUrl ? h('audio', { controls: true, src: audioUrl, style: { width: '100%', marginTop: 6 } }) : null,
                ),
                h(
                  'p',
                  { style: S.hint },
                  `自定义厂商 ${vendors.length} / ${voice.vendorsMax ?? 12} 家；试听只合成不发送，用来验证 key 与端点。脚本厂商会起子进程，超时与输出上限见上面的设置。合成结果保存在 ${view.dataDir}/audio。`,
                ),
              )
            : null,
        ),
      )
    }

    // ── 分析 ────────────────────────────────────────────────────────────────
    function AnalysisTab({ view, run, busy }) {
      const analysis = view.analysis
      const [provider, setProvider] = useState(analysis.model?.provider ?? '')
      const [model, setModel] = useState(analysis.model?.model ?? '')
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '空闲分析'),
            h('div', { style: { flex: 1 } }),
            h(Switch, {
              checked: analysis.enabled,
              onChange: (enabled) => run('analysis.set', { enabled }),
              label: '启用',
            }),
          ),
          h(
            'p',
            { style: S.hint },
            '每次对话开始（这次对话的第一条消息）后 20 分钟触发一次：把这段对话、当前人设卡、状态与已有记忆发给模型，取回好感/情绪增量与新记忆。分析完成之后到来的新消息会重新计时。',
          ),
          h('p', { style: { ...S.hint, color: C.warn } }, '注意：每触发一次就是一次额外的模型请求（会计费）。'),
          h('hr', { style: S.hr }),
          h(
            Field,
            {
              label: '采集范围',
              hint:
                '只采集「伴侣模式」预设的会话。默认再限定为 QQ 等 IM 入站会话：Web GUI / 桌面端发来的消息带 rpcId，一律不采集，所以调试插件、写代码的对话不会进入记忆。',
            },
            h(Select, {
              value: analysis.scope,
              options: [
                { value: 'im', label: '仅 QQ / IM 会话（推荐）' },
                { value: 'preset', label: '伴侣模式的所有会话（含 Web GUI）' },
              ],
              onChange: (scope) => run('analysis.set', { scope }),
            }),
          ),
          h('hr', { style: S.hr }),
          h(
            Field,
            { label: '分析用模型', hint: '留空 = 跟随当前会话的默认模型。' },
            h(
              'div',
              { style: S.row },
              h(Input, { value: provider, onChange: setProvider, placeholder: 'provider（如 deepseek）', style: { maxWidth: 200 } }),
              h(Input, { value: model, onChange: setModel, placeholder: 'model（如 deepseek-chat）', style: { maxWidth: 240 } }),
              Btn({
                kind: 'primary',
                disabled: busy,
                onClick: () =>
                  run('analysis.set', {
                    model: provider.trim() && model.trim() ? { provider: provider.trim(), model: model.trim() } : null,
                  }),
                children: '保存',
              }),
            ),
          ),
          h('hr', { style: S.hr }),
          h('p', { style: S.hint }, view.analysis.privacyNote),
        ),
      )
    }

    // ── 工具 ────────────────────────────────────────────────────────────────
    /** 把一次「挂载自检」结果渲染成每个伴侣会话的状态行。 */
    function renderToolDiagnosis(diagnosis) {
      if (!diagnosis) return []
      if (diagnosis.available === false) {
        return [h('p', { key: 'diagnosis-note', style: S.hint }, diagnosis.note || '当前宿主不支持工具挂载自检。')]
      }
      const sessions = Array.isArray(diagnosis.sessions) ? diagnosis.sessions : []
      if (sessions.length === 0) {
        return [
          h(
            'p',
            { key: 'diagnosis-empty', style: S.hint },
            `没有运行中的「${diagnosis.presetId ?? 'companion'}」会话。先打开一个伴侣会话并发一条消息，再点「检查当前挂载」。`,
          ),
        ]
      }
      const full = diagnosis.full === true
      const nodes = sessions.map((session, index) => {
        const visible = Array.isArray(session.fullOnlyVisible) ? session.fullOnlyVisible : []
        let tone
        let status
        if (session.error) {
          tone = 'danger'
          status = '无法读取工具列表'
        } else if (full) {
          tone = visible.length > 0 ? 'success' : undefined
          status = visible.length > 0 ? '全工具已生效' : '尚未生效'
        } else if (visible.length === 0) {
          tone = 'success'
          status = '聊天模式生效'
        } else {
          tone = 'danger'
          status = '聊天模式未生效'
        }
        return h(
          'div',
          { key: `${session.sessionId || 'session'}-${index}`, style: { ...S.panel, background: C.bg2, padding: 10 } },
          h(
            'div',
            { style: S.row },
            h('strong', null, '伴侣会话'),
            h('span', { style: S.mono }, session.sessionId || '(未知)'),
            h('span', { style: S.badge(tone) }, status),
          ),
          session.error
            ? h('p', { style: S.error }, session.error)
            : h(
                'p',
                { style: S.hint },
                `可见 ${session.toolCount ?? 0} 个工具${visible.length > 0 ? `；工程向工具：${visible.join('、')}` : ''}`,
              ),
          !session.error && !full && visible.length > 0
            ? h('p', { style: S.error }, '这些工具本应在聊天模式隐藏；请重启 DSH 或反馈问题。')
            : null,
          !session.error && full && visible.length === 0
            ? h('p', { style: S.hint }, '刚打开开关时请等一次模型步骤；若一直如此，检查 DSH 日志里的 companion-mode 警告。')
            : null,
          !session.error && visible.length > 0
            ? h('p', { style: S.hint }, `可见示例：${(session.sample ?? []).join('、')}`)
            : null,
        )
      })
      if (Number(diagnosis.total) > sessions.length) {
        nodes.push(
          h(
            'p',
            { key: 'diagnosis-more', style: S.hint },
            `还有 ${Number(diagnosis.total) - sessions.length} 个会话未显示。`,
          ),
        )
      }
      return nodes
    }

    function ToolsTab({ view, run, busy }) {
      const tools = view.tools ?? {}
      const full = tools.full === true
      const [diagnosis, setDiagnosis] = useState(null)
      const diagnose = async () => {
        const result = await run('tools.diagnose')
        if (result?.ok) setDiagnosis(result.value)
      }
      const diagnosisPanel =
        tools.diagnostics === true
          ? h(
              'div',
              { style: S.panel },
              h('h4', { style: S.panelTitle }, '挂载自检'),
              h(
                'p',
                { style: S.hint },
                '检查正在运行的伴侣会话实际可见的工具名。它只读宿主 agents 服务，不改变设置，也不会调用任何工具。切换开关后请等一次模型步骤再检查。',
              ),
              h(
                'div',
                { style: S.row },
                Btn({
                  kind: 'ghost',
                  disabled: busy,
                  onClick: () => void diagnose(),
                  children: '检查当前挂载',
                }),
              ),
              ...renderToolDiagnosis(diagnosis),
            )
          : null
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'div',
          { style: S.panel },
          h(
            'div',
            { style: S.row },
            h('h4', { style: S.panelTitle }, '工具'),
            h('span', { style: S.badge(full ? 'success' : undefined) }, full ? '全工具模式' : '聊天模式'),
          ),
          h(
            'p',
            { style: S.hint },
            '默认只把聊天向工具展示给模型；打开全工具模式后，伴侣预设会像标准预设一样拥有完整的工程向工具。',
          ),
          h(Switch, {
            checked: full,
            onChange: (value) => {
              // 旧的检查结果对应的可能是另一个开关状态，先清掉，避免误导。
              setDiagnosis(null)
              void run('tools.set', { full: value })
            },
            label: '全工具模式（子 agent / workflow / 计划 / goal / todo / 后台任务 / 文档 / 技能 / 插件管理 / Cordis 检查等）',
          }),
          full
            ? h(
                'p',
                { style: { ...S.hint, color: C.warn } },
                '开启后模型可以委派子 agent、运行 workflow、读写文档、管理插件；请只在你信任的会话里使用。',
              )
            : null,
          h(
            'p',
            { style: S.hint },
            '这是全局开关：所有伴侣会话约 1 秒内同步，并在下一次模型步骤生效，不需要重启。关闭时工程向工具的定义不会进入请求。',
          ),
          h(
            'p',
            { style: S.hint },
            '这不会改变 DSH 的权限模式、审批策略或沙箱设置：写文件、执行命令仍受当前会话的权限设置约束。',
          ),
          h('hr', { style: S.hr }),
          h(
            'p',
            { style: S.hint },
            '默认关闭时隐藏的工程向工具：子 agent、workflow、计划模式、goal、todo、后台任务、Office / 文档、技能、插件管理、Cordis 检查、ask_user_question、apply_patch 等。',
          ),
        ),
        diagnosisPanel,
      )
    }

    // ── 根组件 ──────────────────────────────────────────────────────────────
    function CompanionSection() {
      installStyles()
      const [view, setView] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [tab, setTab] = useState('cards')
      const [userKey, setUserKey] = useState(null)
      const userKeyRef = useRef(null)

      const reload = useCallback(async (preferredUserKey) => {
        const wanted = preferredUserKey === undefined ? userKeyRef.current : preferredUserKey
        try {
          const result = await post('state', wanted ? { userKey: wanted } : {})
          if (!result?.ok) {
            setError(result?.message ?? '读取设置失败')
            return undefined
          }
          setError('')
          setView(result.value)
          const selected = result.value?.selectedUserKey
          if (selected) {
            userKeyRef.current = selected
            setUserKey(selected)
          }
          return result
        } catch (caught) {
          setError(caught instanceof Error ? caught.message : String(caught))
          return undefined
        }
      }, [])

      useEffect(() => {
        void reload()
      }, [reload])

      const run = useCallback(
        async (type, payload, preset) => {
          setBusy(true)
          try {
            const result = preset ?? (await post('action', { type, payload }))
            if (!result?.ok) setError(result?.message ?? result?.code ?? '操作失败')
            else setError('')
            await reload()
            return result
          } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught))
            return { ok: false }
          } finally {
            setBusy(false)
          }
        },
        [reload],
      )

      const selectUser = useCallback(
        async (next) => {
          userKeyRef.current = next
          setUserKey(next)
          await run('user.select', { userKey: next })
        },
        [run],
      )

      const tabs = useMemo(
        () => [
          { id: 'cards', label: '人设卡' },
          { id: 'state', label: '状态与记忆' },
          { id: 'reply', label: '回复' },
          { id: 'tools', label: '工具' },
          { id: 'sticker', label: '表情包' },
          { id: 'voice', label: '语音' },
          { id: 'analysis', label: '空闲分析' },
        ],
        [],
      )

      if (!view) {
        return h(
          'div',
          { className: 'dsh-cm', style: S.root },
          error ? h('p', { style: S.error }, error) : h('p', { style: S.hint }, '正在读取伴侣模式设置…'),
          Btn({ kind: 'ghost', onClick: () => void reload(), children: '重试' }),
        )
      }

      return h(
        'div',
        { className: 'dsh-cm', style: S.root },
        h('div', { style: S.tabs }, tabs.map((entry) => h('div', { key: entry.id, style: S.tab(tab === entry.id), onClick: () => setTab(entry.id) }, entry.label))),
        error ? h('p', { style: S.error }, error) : null,
        tab === 'cards' ? h(CardsTab, { view, run, busy }) : null,
        tab === 'state' ? h(StateTab, { view, run, busy, userKey, onSelectUser: selectUser }) : null,
        tab === 'reply' ? h(ReplyTab, { view, run, busy }) : null,
        tab === 'tools' ? h(ToolsTab, { view, run, busy }) : null,
        tab === 'sticker' ? h(StickerTab, { view, run, busy }) : null,
        tab === 'voice' ? h(VoiceTab, { view, run, busy }) : null,
        tab === 'analysis' ? h(AnalysisTab, { view, run, busy }) : null,
        h('p', { style: S.mono }, `数据目录：${view.dataDir}`),
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      const slots = ctx.slots
      if (!slots) return
      ctx.effect(
        () =>
          slots.inject('settings.section', () =>
            slots.register(
              {
                name: 'settings.section',
                id: 'companion-mode',
                order: 9,
                label: '伴侣模式',
              },
              CompanionSection,
            ),
          ),
        'companion-mode: settings section',
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'companion-mode-client'
    return module.exports
  },
})
