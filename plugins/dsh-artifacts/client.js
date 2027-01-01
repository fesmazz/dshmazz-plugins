/**
 * Web UI half of the Artifacts plugin: the tab in the right Sidebar and the card of
 * the tool `artifact` in the chat (docs/artifacts/specs/page-and-tab.md, sections 4 to 6).
 *
 * What comes from an artifact is shown as text, or in the page frame, and nowhere else.
 * All requests go to the routes of this plugin.
 */
window.__ModuleLoader__.load({
  id: '@fesmazz/dsh-artifacts',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-artifacts'
    const TYPE_ID = '@fesmazz/dsh-artifacts/tab'
    const KIND = 'dsh-artifacts'
    const TOOL = 'artifact'
    const REVISION_MS = 5000
    const REQUEST_MS = 30000
    /** A longer source is cut here; the whole text is in the download. */
    const SOURCE_SHOWN = 300000
    const MESSAGE_SHOWN = 500
    /** From this share of the store on, the list says that it is nearly full. */
    const NEARLY_FULL = 0.95
    const ID_RE = /^[a-z2-7]{16}$/
    const CARD_ACTIONS = ['create', 'update', 'read', 'list']
    const PARTS = ['on', 'off', 'name-taken', 'store-place-unsafe']
    const ENGINES = ['chromium', 'gecko', 'webkit']

    const en = {
      language: 'en',
      'tab.title': 'Artifacts',
      'guide.description': 'Pages made by the agent, with their versions',
      'made-by-agent': 'Made by the agent. Do not type passwords here',
      loading: 'Loading…',
      'try-again': 'Try again',
      'check-again': 'Check again',
      back: 'Back to the list',
      cancel: 'Cancel',
      'part.off': 'Artifacts are switched off. To use them, set artifacts.enabled to true in the settings of this plugin and restart DSH.',
      'part.refused': 'Artifacts are switched on, but DSH did not accept a part of this plugin. Read the notes below and restart DSH. If that does not help, update DSH and this plugin.',
      'part.notes': 'Notes from DSH:',
      'part.name-taken': 'Another plugin already has a tool named "artifact". Remove one of the two and restart DSH.',
      'part.store-place-unsafe': 'The folder where pages are kept cannot be used safely. On the computer that runs DSH, check that the folder belongs to you and that only you can open it. Then check again.',
      'engine.title': 'Pages are hidden in this browser for now',
      'engine.text': 'The agent can already make and keep pages. They stay hidden here until the safety test has passed for this browser ({engine}). The test checks that a page cannot send data out.',
      'engine.next': 'Meanwhile, you can read the code, change the version, and restore, delete or download a page.',
      'engine.short': 'The page stays hidden in this browser until the safety test has passed. You can read its code below.',
      'engine.chromium': 'Chrome, Edge or similar',
      'engine.gecko': 'Firefox',
      'engine.webkit': 'Safari, or any browser on an iPhone or iPad',
      'engine.unknown': 'not recognised',
      'list.label': 'List of pages',
      'list.filter': 'Which pages to show',
      'list.here': 'This folder',
      'list.all': 'All ({count})',
      'list.empty': 'Nothing here yet. Ask the agent in the chat to make a page.',
      'list.empty-here': 'No page from this folder yet. Ask the agent in the chat to make one, or choose "All".',
      'list.unknown-folder': 'It is not known which folder this chat uses, so you see the pages of all folders.',
      'list.size': '{used} of {max} used',
      'list.nearly-full': 'The space for pages is full or nearly full. Delete pages that you no longer need.',
      'row.version': 'Version {version}',
      'row.report': 'Test report',
      'row.damaged': 'Damaged page: its files cannot be read. You can delete it.',
      'row.newer': 'Made by a newer version of this plugin. Update the plugin to open it. Its files were not changed.',
      'version.label': 'Version',
      'version.option': 'Version {version}, {when}',
      'version.latest': ' (newest)',
      'version.by-user': ', restored by you from version {from}',
      'version.older': 'This is version {version}. The newest is version {latest}.',
      'version.show-latest': 'Show the newest',
      'view.label': 'What to show',
      'view.page': 'Page',
      'view.source': 'Code',
      'page.show': 'Show page',
      'page.show-hint': 'The page is not loaded. It runs only when you ask for it.',
      'page.frame': 'Page made by the agent',
      'page.links': 'Links inside the page do nothing.',
      'page.open-ways': 'In this browser, a page may still reach the network in these ways: {ways}.',
      'page.new-tab': 'Open in new tab',
      'source.label': 'Code of the page',
      'source.cut': 'Only the start is shown. Download the page to have all of it.',
      download: 'Download',
      'download.note': 'A downloaded page has fewer protections than here: outside DSH it may send out what it contains. Open it only if you trust it.',
      'download.go': 'Download the file',
      restore: 'Restore',
      'restore.ask': 'Version {version} will be copied as a new version and become the newest. No version is lost.',
      'restore.go': 'Restore version {version}',
      'restore.done': 'Done: version {version} is the newest now.',
      'restore.unchanged': 'Nothing to restore: the newest version is already the same.',
      delete: 'Delete',
      'delete.ask': 'The page and all its versions will be deleted. This cannot be undone.',
      'delete.newest': 'Newest version: {version}.',
      'delete.go': 'Delete for good',
      'delete.done': 'The page was deleted.',
      'error.unreachable': 'DSH did not answer. Check the connection, and reload DSH if you were signed out.',
      'error.not-found': 'This page or version is no longer there. Go back to the list.',
      'error.version-conflict': 'The page changed in the meantime. Look at the newest version and try again.',
      'error.too-large': 'This version is larger than the limit in the settings of the plugin.',
      'error.too-many-versions': 'This page has reached its limit of versions. Ask the agent to make a new page, and delete this one if you no longer need it.',
      'error.store-full': 'There is no more space for pages. Delete some that you no longer need and try again.',
      'error.store-busy': 'Another change is being saved. Try again in a moment.',
      'error.store-place-unsafe': 'The folder where pages are kept cannot be used safely. On the computer that runs DSH, check that it belongs to you and that only you can open it.',
      'error.damaged': 'The files of this page or version are damaged. Choose another version if there is one, or delete the page.',
      'error.newer-format': 'A newer version of this plugin made this page. Update the plugin to open it. Its files were not changed.',
      'error.write-failed': 'The disk did not take the change. What was there before is still there.',
      'error.unknown': 'DSH did not accept this. Reload DSH and try again.',
      'card.working': 'Working on a page…',
      'card.create': 'Page created',
      'card.update': 'Page updated',
      'card.read': 'Page read',
      'card.list': 'Pages listed',
      'card.other': 'Artifact',
      'card.failed': 'The call failed',
      'card.no-details': 'The call ended without details.',
      'card.open': 'Open',
      'card.inspect': 'Details',
    }
    const pt = {
      language: 'pt-BR',
      'tab.title': 'Artefatos',
      'guide.description': 'Páginas feitas pelo agente, com as suas versões',
      'made-by-agent': 'Feito pelo agente. Não digite senhas aqui',
      loading: 'Carregando…',
      'try-again': 'Tentar de novo',
      'check-again': 'Verificar de novo',
      back: 'Voltar à lista',
      cancel: 'Cancelar',
      'part.off': 'Os artefatos estão desligados. Para usar, mude artifacts.enabled para true nas configurações deste plugin e reinicie o DSH.',
      'part.refused': 'Os artefatos estão ligados, mas o DSH não aceitou uma parte deste plugin. Leia os avisos abaixo e reinicie o DSH. Se não resolver, atualize o DSH e este plugin.',
      'part.notes': 'Avisos do DSH, em inglês:',
      'part.name-taken': 'Outro plugin já tem uma ferramenta chamada "artifact". Remova um dos dois e reinicie o DSH.',
      'part.store-place-unsafe': 'A pasta onde as páginas ficam guardadas não pode ser usada com segurança. No computador que roda o DSH, confira se a pasta é sua e se só você pode abri-la. Depois, verifique de novo.',
      'engine.title': 'Por enquanto, as páginas ficam ocultas neste navegador',
      'engine.text': 'O agente já pode criar e guardar páginas. Elas continuam ocultas aqui até que o teste de segurança passe neste navegador ({engine}). O teste confere se uma página não consegue enviar dados para fora.',
      'engine.next': 'Enquanto isso, você pode ler o código, trocar de versão e restaurar, excluir ou baixar uma página.',
      'engine.short': 'A página fica oculta neste navegador até que o teste de segurança passe. Você pode ler o código abaixo.',
      'engine.chromium': 'Chrome, Edge ou parecido',
      'engine.gecko': 'Firefox',
      'engine.webkit': 'Safari, ou qualquer navegador no iPhone ou iPad',
      'engine.unknown': 'não reconhecido',
      'list.label': 'Lista de páginas',
      'list.filter': 'Quais páginas mostrar',
      'list.here': 'Esta pasta',
      'list.all': 'Todas ({count})',
      'list.empty': 'Ainda não há nada aqui. Peça ao agente, na conversa, para criar uma página.',
      'list.empty-here': 'Ainda não há página desta pasta. Peça uma ao agente, na conversa, ou escolha "Todas".',
      'list.unknown-folder': 'Não dá para saber qual pasta esta conversa usa. Por isso, aparecem as páginas de todas as pastas.',
      'list.size': '{used} de {max} em uso',
      'list.nearly-full': 'O espaço para páginas está cheio ou quase cheio. Exclua as que você não usa mais.',
      'row.version': 'Versão {version}',
      'row.report': 'Relatório de teste',
      'row.damaged': 'Página danificada: não foi possível ler os arquivos. Você pode excluir.',
      'row.newer': 'Feita por uma versão mais nova deste plugin. Atualize o plugin para abrir. Os arquivos não foram alterados.',
      'version.label': 'Versão',
      'version.option': 'Versão {version}, {when}',
      'version.latest': ' (mais nova)',
      'version.by-user': ', restaurada por você da versão {from}',
      'version.older': 'Esta é a versão {version}. A mais nova é a versão {latest}.',
      'version.show-latest': 'Mostrar a mais nova',
      'view.label': 'O que mostrar',
      'view.page': 'Página',
      'view.source': 'Código',
      'page.show': 'Mostrar página',
      'page.show-hint': 'A página não está carregada. Ela só roda quando você pede.',
      'page.frame': 'Página feita pelo agente',
      'page.links': 'Os links dentro da página não funcionam.',
      'page.open-ways': 'Neste navegador, uma página ainda pode acessar a rede destas formas: {ways}.',
      'page.new-tab': 'Abrir em nova aba',
      'source.label': 'Código da página',
      'source.cut': 'Aqui aparece só o começo. Baixe a página para ter tudo.',
      download: 'Baixar',
      'download.note': 'Uma página baixada tem menos proteção do que aqui: fora do DSH, ela pode enviar o que contém. Abra só se você confia nela.',
      'download.go': 'Baixar o arquivo',
      restore: 'Restaurar',
      'restore.ask': 'A versão {version} será copiada como uma versão nova e passará a ser a mais nova. Nenhuma versão se perde.',
      'restore.go': 'Restaurar a versão {version}',
      'restore.done': 'Pronto: a versão {version} agora é a mais nova.',
      'restore.unchanged': 'Nada a restaurar: a versão mais nova já é igual.',
      delete: 'Excluir',
      'delete.ask': 'A página e todas as suas versões serão excluídas. Não dá para desfazer.',
      'delete.newest': 'Versão mais nova: {version}.',
      'delete.go': 'Excluir de vez',
      'delete.done': 'A página foi excluída.',
      'error.unreachable': 'O DSH não respondeu. Confira a conexão e, se a sua sessão terminou, recarregue o DSH.',
      'error.not-found': 'Esta página ou versão não existe mais. Volte à lista.',
      'error.version-conflict': 'A página mudou nesse meio-tempo. Veja a versão mais nova e tente de novo.',
      'error.too-large': 'Esta versão é maior do que o limite nas configurações do plugin.',
      'error.too-many-versions': 'Esta página chegou ao limite de versões. Peça ao agente para criar uma página nova e exclua esta se não precisar mais dela.',
      'error.store-full': 'Não há mais espaço para páginas. Exclua algumas que você não usa mais e tente de novo.',
      'error.store-busy': 'Outra mudança está sendo salva. Tente de novo daqui a pouco.',
      'error.store-place-unsafe': 'A pasta onde as páginas ficam guardadas não pode ser usada com segurança. No computador que roda o DSH, confira se ela é sua e se só você pode abri-la.',
      'error.damaged': 'Os arquivos desta página ou versão estão danificados. Escolha outra versão, se houver, ou exclua a página.',
      'error.newer-format': 'Uma versão mais nova deste plugin fez esta página. Atualize o plugin para abrir. Os arquivos não foram alterados.',
      'error.write-failed': 'Não foi possível gravar a mudança no disco. O que havia antes continua lá.',
      'error.unknown': 'O DSH não aceitou o pedido. Recarregue o DSH e tente de novo.',
      'card.working': 'Trabalhando em uma página…',
      'card.create': 'Página criada',
      'card.update': 'Página atualizada',
      'card.read': 'Página lida',
      'card.list': 'Páginas listadas',
      'card.other': 'Artefato',
      'card.failed': 'A chamada falhou',
      'card.no-details': 'A chamada terminou sem detalhes.',
      'card.open': 'Abrir',
      'card.inspect': 'Detalhes',
    }

    // ---- text from outside ----

    /** Control, format and direction characters and line separators; not tab, line break, or the joiners of scripts and emoji. */
    const HIDDEN_RE = /(?![\t\n\u200c\u200d])[\p{Cc}\p{Cf}\u2028\u2029]/gu

    /** Text of an artifact or a tool: hidden characters become their code (TB-17). */
    function shown(text, max = Infinity) {
      const value = String(text).replaceAll('\r\n', '\n')
      const cut = value.length > max ? `${value.slice(0, max)}…` : value
      return cut.replace(HIDDEN_RE, (character) => `[U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`)
    }

    /** A title, a folder or an id. `bdi` keeps its writing direction to itself. */
    const Name = ({ text }) => h('bdi', { style: S.name }, shown(text, 300))

    function bytesText(bytes, t) {
      if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
      const [value, unit] = bytes < 1024 ** 2 ? [bytes / 1024, 'KB'] : [bytes / 1024 ** 2, 'MB']
      return `${value.toLocaleString(t('language'), { maximumFractionDigits: 1 })} ${unit}`
    }

    function timeText(iso, t) {
      const time = new Date(iso)
      return Number.isNaN(time.getTime()) ? '—' : time.toLocaleString(t('language'), { dateStyle: 'short', timeStyle: 'short' })
    }

    const errorText = (code, t) => t(Object.hasOwn(en, `error.${code}`) ? `error.${code}` : 'error.unknown')

    // ---- requests ----

    /** The address of a route. It follows the base of the document, so DSH can run under a path (TB-2). */
    function addressOf(route, query = {}) {
      const url = new URL(`api/dsh-artifacts/${route}`, document.baseURI)
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
      return url.href
    }

    /**
     * Ask a route. It never throws.
     * @param {string} route
     * @param {{query?: object, body?: object, as?: 'json'|'text'}} [options] - a body makes it a POST.
     * @returns {Promise<{ok: true, value: any}|{ok: false, code: string}>}
     */
    async function ask(route, { query, body, as = 'json' } = {}) {
      try {
        const response = await fetch(addressOf(route, query), {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: AbortSignal.timeout(REQUEST_MS),
          ...(body !== undefined && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        })
        if (response.ok) return { ok: true, value: as === 'text' ? await response.text() : await response.json() }
        const { code } = await response.json()
        return { ok: false, code: typeof code === 'string' ? code : 'unreachable' }
      } catch {
        return { ok: false, code: 'unreachable' }
      }
    }

    const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
    const isId = (value) => typeof value === 'string' && ID_RE.test(value)
    const isVersionNumber = (value) => Number.isSafeInteger(value) && value >= 1

    // ---- state ----

    function createEmitter() {
      const listeners = new Set()
      return {
        emit() { for (const listener of [...listeners]) listener() },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    /** The answer of `status`, one for all tabs: read at start, and again only on a press (TB-1). */
    function createStatus(onChange) {
      const { emit, subscribe } = createEmitter()
      let state = { phase: 'loading' }
      const set = (next) => {
        state = next
        onChange(state)
        emit()
      }
      return {
        subscribe,
        getSnapshot: () => state,
        async load() {
          set({ phase: 'loading' })
          const answer = await ask('status')
          const part = answer.value?.parts?.artifacts
          if (!answer.ok || !PARTS.includes(part)) return set({ phase: 'error', code: answer.ok ? 'unknown' : answer.code })
          const { engine, pageAllowed, openWays, warnings, isSwitchedOn } = answer.value
          const textsOnly = (list) => (Array.isArray(list) ? list.filter((item) => typeof item === 'string') : [])
          return set({
            phase: 'ready', part, pageAllowed: pageAllowed === true,
            engine: ENGINES.includes(engine) ? engine : 'unknown',
            openWays: textsOnly(openWays),
            warnings: textsOnly(warnings),
            /** Only then does the advice to switch it on help. */
            isSwitchedOff: isSwitchedOn === false,
          })
        },
      }
    }

    const latestOf = (meta) => meta.versions.at(-1).n
    /** An answer about the artifact itself. Every other failure can pass, so it is asked again. */
    const isFinal = (code) => ['not-found', 'damaged', 'newer-format'].includes(code)
    const isMeta = (value) => isObject(value) && Array.isArray(value.versions) && value.versions.length > 0 && value.versions.every((version) => isVersionNumber(version?.n))

    /**
     * What one tab shows, kept while the tab is open (section 9: memory of the tab).
     *
     * `selected.version` is `null` while the tab follows the newest version (TB-6).
     * `isShown` says that the page is loaded; only a press sets it (TB-14).
     * `focusNumber` counts the wishes for the focus; `takeFocus` gives the last one.
     */
    function createTab({ sessionId, status }) {
      const { emit, subscribe } = createEmitter()
      let state = {
        list: { phase: 'loading', items: [], totalBytes: 0, maxBytes: 0 },
        filter: 'here', selected: null, meta: null, view: 'page', isShown: false, source: null,
        confirm: null, isDownloadNoteOpen: false, isBusy: false, notice: null, focusNumber: 0,
      }
      const activity = { isVisible: false, isAwake: false, isRunning: false }
      let revision
      let timer
      let reading
      let isStale = false
      let navigation = 0
      let metaNumber = 0
      let focusWish = []
      let isLateWish = false
      let isOnScreen = false

      const set = (change) => {
        state = { ...state, ...change }
        emit()
      }
      /**
       * A press of the user took away or replaced what had the focus. The first of
       * `places` that is on the screen gets it with this change, or nothing does:
       * a tab that is not visible has no use for it later (TB-12, TB-18).
       */
      const setWithFocus = (change, ...places) => {
        if (!isOnScreen) return set(change)
        focusWish = places
        isLateWish = false
        return set({ ...change, focusNumber: state.focusNumber + 1 })
      }
      const isOn = () => status.getSnapshot().part === 'on'
      const versionShown = () => (state.meta?.phase === 'ready' ? state.selected.version ?? latestOf(state.meta.value) : undefined)
      const isSourceShown = () => state.view === 'source' || status.getSnapshot().pageAllowed !== true

      /** @returns {Promise<boolean>} false when it has to be asked again. The same for `loadMeta`. */
      async function loadSource() {
        const version = versionShown()
        if (version === undefined || !isSourceShown()) return true
        const { id } = state.selected
        if (state.source?.id === id && state.source.version === version && (state.source.phase !== 'error' || isFinal(state.source.code))) return true
        // An error stays on view, with its button, while the same text is asked for again.
        const isAgain = state.source?.phase === 'error' && state.source.id === id && state.source.version === version
        const source = isAgain ? { ...state.source } : { id, version, phase: 'loading' }
        set({ source })
        const answer = await ask('source', { query: { id, v: version }, as: 'text' })
        if (state.source !== source) return true
        set({ source: answer.ok ? { id, version, phase: 'ready', text: answer.value } : { id, version, phase: 'error', code: answer.code } })
        return answer.ok || isFinal(answer.code)
      }

      async function loadMeta() {
        const { selected } = state
        if (selected === null) return true
        metaNumber += 1
        const number = metaNumber
        const answer = await ask('meta', { query: { id: selected.id } })
        // Only the last question counts: an earlier answer can be older than what is on view.
        if (number !== metaNumber || state.selected?.id !== selected.id) return false
        if (!answer.ok || !isMeta(answer.value)) {
          const code = answer.ok ? 'unknown' : answer.code
          // A lost connection does not take away what is on view.
          if (code === 'unreachable' && state.meta.phase === 'ready') set({ notice: { code, isOfRead: true } })
          else set({ meta: { phase: 'error', code }, isShown: false, confirm: null })
          return isFinal(code)
        }
        const meta = { phase: 'ready', value: answer.value }
        const { version } = state.selected
        // The newest version, and one that does not exist, mean: follow the newest.
        const isPinned = version !== latestOf(answer.value) && answer.value.versions.some(({ n }) => n === version)
        set({ meta, selected: { id: selected.id, version: isPinned ? version : null } })
        return loadSource()
      }

      /** @returns {Promise<boolean>} true when the list and the open artifact are up to date. */
      async function readAll() {
        let isRead
        do {
          isStale = false
          const number = await ask('revision')
          const answer = await ask('list', { query: { session: sessionId } })
          const isList = answer.ok && Array.isArray(answer.value?.items)
          if (isList) {
            const { items, totalBytes, maxBytes } = answer.value
            set({ list: { phase: 'ready', items: items.filter((row) => isObject(row) && isId(row.id)), totalBytes, maxBytes } })
          } else if (state.list.phase !== 'ready') set({ list: { ...state.list, phase: 'error', code: answer.ok ? 'unknown' : answer.code } })
          else set({ notice: { code: answer.ok ? 'unknown' : answer.code, isOfRead: true } })
          const isMetaRead = await loadMeta()
          isRead = number.ok && isList && isMetaRead
          // Without the number the next look finds a change, and reads again.
          revision = isRead ? number.value?.revision : undefined
          if (isRead && state.notice?.isOfRead) set({ notice: null })
        } while (isStale)
        reading = undefined
        return isRead
      }

      /** Read the change number, then the list and the open artifact. Calls that come meanwhile become one more round. */
      function refresh() {
        if (!isOn()) return Promise.resolve(false)
        if (reading === undefined) reading = readAll()
        else isStale = true
        return reading
      }

      /** TB-11: there is a timer only while the tab is visible and the Session runs. */
      function schedule() {
        clearTimeout(timer)
        timer = undefined
        if (!activity.isVisible || !activity.isAwake || !activity.isRunning || !isOn()) return
        timer = setTimeout(async () => {
          const answer = await ask('revision')
          if (answer.ok && answer.value?.revision !== revision) await refresh()
          schedule()
        }, REVISION_MS)
      }

      function select(id, version, isShown) {
        setWithFocus({ selected: { id, version }, meta: { phase: 'loading' }, view: 'page', isShown, source: null, confirm: null, isDownloadNoteOpen: false, notice: null }, 'heading')
        return loadMeta()
      }

      /**
       * The end of a change. The user may have gone on meanwhile, so the notice comes only
       * where `isHere`, and the focus moves only from the question that is still there.
       */
      function endChange(confirm, isHere, { notice, ...change }, ...places) {
        const isAsked = state.confirm === confirm
        const end = { ...change, isBusy: false, ...(isAsked && { confirm: null }), ...(isHere && { notice }) }
        if (!isAsked || !isOnScreen) return set(end)
        focusWish = places
        isLateWish = true
        return set({ ...end, focusNumber: state.focusNumber + 1 })
      }

      async function restore(confirm) {
        const { id, version, baseVersion } = confirm
        const answer = await ask('restore', { body: { id, version, baseVersion } })
        // The new version is read first, so the page on view changes only once.
        const isRead = await refresh()
        const isNew = answer.ok && isVersionNumber(answer.value?.version) && answer.value.version !== baseVersion
        let notice = { code: answer.code }
        if (answer.ok) notice = isNew ? { text: 'restore.done', values: { version: answer.value.version } } : { text: 'restore.unchanged' }
        const isHere = state.selected?.id === id
        endChange(confirm, isHere, { notice: { ...notice, isOfRead: !isRead }, ...(answer.ok && isHere && { selected: { id, version: null } }) }, 'notice', 'heading')
        await loadSource()
      }

      async function remove(confirm) {
        const { id } = confirm
        const answer = await ask('delete', { body: { id } })
        const isOpen = answer.ok && state.selected?.id === id
        endChange(confirm, isOpen || state.selected === null || state.selected.id === id, {
          notice: answer.ok ? { text: 'delete.done' } : { code: answer.code },
          ...(isOpen && { selected: null, meta: null, isShown: false, source: null, isDownloadNoteOpen: false }),
        }, answer.ok ? 'heading' : 'notice', 'heading')
        await refresh()
      }

      return {
        subscribe,
        getSnapshot: () => state,
        refresh,
        versionShown,

        setOnScreen(isIt) {
          isOnScreen = isIt
          if (!isIt) focusWish = []
        },

        /** Called on every change of what the user sees and of the run. */
        setActivity(next) {
          const before = { ...activity }
          Object.assign(activity, next)
          if (before.isVisible && !activity.isVisible && state.isShown) set({ isShown: false })
          const hasAppeared = !before.isVisible && activity.isVisible
          const hasEnded = before.isRunning && !activity.isRunning
          if (activity.isVisible && (hasAppeared || hasEnded)) refresh()
          schedule()
        },

        /** DSH counts each `openTab`; a number that was seen before is no new press. */
        navigate({ revision: number, params }) {
          if (number <= navigation) return
          navigation = number
          if (isObject(params) && isId(params.id)) select(params.id, isVersionNumber(params.version) ? params.version : null, true)
        },

        /** The places that may get the focus, given once. `isLate`: the press was a while ago. */
        takeFocus() {
          const wish = { places: focusWish, isLate: isLateWish }
          focusWish = []
          return wish
        },

        open: (id) => select(id, null, true),
        back() {
          setWithFocus({ selected: null, meta: null, isShown: false, source: null, confirm: null, isDownloadNoteOpen: false, notice: null }, 'heading')
        },
        /** "Try again" goes away when it works, so the focus moves to what stays. */
        retry() {
          setWithFocus({}, 'heading')
          return refresh()
        },
        retryMeta() {
          setWithFocus({ meta: { phase: 'loading' } }, 'heading')
          return loadMeta()
        },
        retrySource() {
          setWithFocus({ source: null }, 'heading')
          return loadSource()
        },
        retryStatus() {
          setWithFocus({}, 'tab')
          return status.load()
        },
        setFilter: (filter) => set({ filter }),
        setView(view) {
          set({ view, isShown: view === 'page' })
          return loadSource()
        },
        setVersion(version) {
          set({ selected: { id: state.selected.id, version: version === latestOf(state.meta.value) ? null : version }, isShown: !isSourceShown(), confirm: null, notice: null })
          return loadSource()
        },
        showLatest() {
          this.setVersion(latestOf(state.meta.value))
          setWithFocus({}, 'version')
        },
        /** The focus stays outside the page, which could read what is typed. */
        showPage: () => setWithFocus({ isShown: true }, 'view-page'),
        setDownloadNote: (isOpen) => setWithFocus({ isDownloadNoteOpen: isOpen }, isOpen ? 'download-note' : 'download'),

        /** First press: only says what will happen (TB-7). */
        askRestore() {
          const { id, title } = state.meta.value
          setWithFocus({ confirm: { kind: 'restore', id, title, version: versionShown(), baseVersion: latestOf(state.meta.value) }, notice: null }, 'confirm')
        },
        askDelete(id, title, version) { setWithFocus({ confirm: { kind: 'delete', id, title, version }, notice: null }, 'confirm') },
        cancel() {
          const { kind, id } = state.confirm
          setWithFocus({ confirm: null }, `${kind}-${id}`, 'heading')
        },
        /** Second press: does what the first one showed. */
        confirm() {
          const { confirm, isBusy } = state
          if (confirm === null || isBusy) return undefined
          set({ isBusy: true, notice: null })
          return confirm.kind === 'delete' ? remove(confirm) : restore(confirm)
        },
      }
    }

    // ---- look ----

    const C = {
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      border: 'var(--dsw-alias-border-l2)',
      hover: 'var(--dsw-alias-interactive-bg-hover)',
      error: 'var(--dsw-alias-state-error-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
    }
    const wrap = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' }
    const box = { border: `1px solid ${C.border}`, borderRadius: '8px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }
    const button = {
      boxSizing: 'border-box', minHeight: '30px', padding: '4px 10px', border: `1px solid ${C.border}`, borderRadius: '7px', background: 'transparent', color: C.primary,
      font: 'inherit', textDecoration: 'none', cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
    }
    const S = {
      tab: {
        boxSizing: 'border-box', height: '100%', minWidth: 0, overflowY: 'auto', padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px',
        color: C.primary, fontFamily: 'var(--dsw-font-family)', fontSize: '13px', lineHeight: '19px',
      },
      name: { overflowWrap: 'anywhere' },
      heading: { margin: 0, fontSize: '15px', lineHeight: '21px', fontWeight: 600 },
      text: { margin: 0, overflowWrap: 'anywhere' },
      small: { margin: 0, color: C.secondary, fontSize: '12px', lineHeight: '17px', overflowWrap: 'anywhere' },
      wrap,
      box,
      warnBox: { ...box, borderColor: C.warn },
      errorBox: { ...box, borderColor: C.error },
      button,
      pressed: { ...button, background: C.hover, fontWeight: 600 },
      danger: { ...button, color: C.error, borderColor: C.error },
      select: { ...button, maxWidth: '100%', minWidth: 0 },
      list: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '6px' },
      row: { ...button, width: '100%', padding: '8px 10px', flexDirection: 'column', alignItems: 'flex-start', gap: '2px', textAlign: 'start' },
      frame: { flex: '1 0 320px', width: '100%', minHeight: '320px', boxSizing: 'border-box', border: `1px solid ${C.border}`, borderRadius: '8px', background: 'white' },
      source: {
        flex: '1 0 240px', minHeight: '240px', margin: 0, boxSizing: 'border-box', overflow: 'auto', padding: '10px', border: `1px solid ${C.border}`, borderRadius: '8px',
        fontFamily: 'var(--ds-font-family-code)', fontSize: '12px', lineHeight: '17px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', tabSize: 2,
      },
      card: { ...box, ...wrap, flexDirection: 'row', margin: '4px 0', color: C.primary, fontSize: '13px', lineHeight: '19px' },
      cardText: { flex: '1 1 160px', minWidth: 0 },
    }

    const useStore = (store) => React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    /** `place` is the ref by which the tab can give a button the focus. */
    const Button = ({ style = S.button, place, children, ...props }) => h('button', { type: 'button', ref: place, style, ...props }, children)
    const Small = ({ children }) => h('p', { style: S.small }, children)

    /**
     * The places of a tab that can get the focus, by their names.
     * @returns {(name: string) => {current: object|null}} the ref of a place.
     */
    function useFocusPlaces(tab, focusNumber) {
      const places = React.useRef(new Map()).current
      const placeOf = (name) => {
        if (!places.has(name)) places.set(name, { current: null })
        return places.get(name)
      }
      React.useEffect(() => {
        const { places: names, isLate } = tab.takeFocus()
        // The question is gone by now, so a focus that is still somewhere is where the user went meanwhile.
        const at = document.activeElement
        if (isLate && at && at !== document.body) return
        names.map((name) => placeOf(name).current).find((element) => element !== null)?.focus()
      }, [tab, focusNumber])
      return placeOf
    }

    // ---- parts of the tab ----

    /** A state with its text and its next step. */
    function Message({ text, place, isError = false, children }) {
      return h('div', { ref: place, tabIndex: place && -1, style: isError ? S.errorBox : S.box, role: isError ? 'alert' : 'status' }, h('p', { style: S.text }, text), children && h('div', { style: S.wrap }, children))
    }

    function Notice({ t, tab, placeOf, notice }) {
      if (notice === null) return null
      return h(Message, { place: placeOf('notice'), text: notice.code === undefined ? t(notice.text, notice.values) : errorText(notice.code, t), isError: notice.code !== undefined },
        notice.isOfRead && h(Button, { onClick: () => tab.retry() }, t('try-again')))
    }

    /** EN-4: why no page is shown here, and what is possible meanwhile. */
    function EngineNote({ t, status }) {
      if (status.pageAllowed) return null
      return h('div', { style: S.warnBox, role: 'note' },
        h('strong', null, t('engine.title')),
        h('p', { style: S.text }, t('engine.text', { engine: t(`engine.${status.engine}`) })),
        h('p', { style: S.text }, t('engine.next')))
    }

    /** The second step of restore and delete. */
    function Confirm({ t, tab, placeOf, confirm, isBusy }) {
      const isDelete = confirm.kind === 'delete'
      return h('div', { ref: placeOf('confirm'), tabIndex: -1, role: 'group', 'aria-label': t(confirm.kind), style: isDelete ? S.errorBox : S.warnBox },
        h('strong', null, h(Name, { text: confirm.title ?? confirm.id })),
        h('p', { style: S.text }, isDelete ? t('delete.ask') : t('restore.ask', { version: confirm.version })),
        isDelete && confirm.version !== undefined && h(Small, null, t('delete.newest', { version: confirm.version })),
        h('div', { style: S.wrap },
          h(Button, { style: isDelete ? S.danger : S.button, disabled: isBusy, onClick: () => tab.confirm() }, isDelete ? t('delete.go') : t('restore.go', { version: confirm.version })),
          h(Button, { disabled: isBusy, onClick: () => tab.cancel() }, t('cancel'))))
    }

    /** One artifact of the list. A row that cannot be opened says why. */
    function Row({ t, tab, placeOf, state, row, hasFolder }) {
      if (row.newerFormat) return h('li', { style: S.box }, h('span', null, t('row.newer')), h(Small, null, h(Name, { text: row.id })))
      if (row.damaged) {
        const isAsked = state.confirm?.id === row.id
        return h('li', { style: S.box }, h('span', null, t('row.damaged')), h(Small, null, h(Name, { text: row.id })),
          isAsked ? h(Confirm, { t, tab, placeOf, confirm: state.confirm, isBusy: state.isBusy }) : h('div', null, h(Button, { place: placeOf(`delete-${row.id}`), onClick: () => tab.askDelete(row.id) }, t('delete'))))
      }
      const facts = [t('row.version', { version: row.version }), bytesText(row.bytes, t), timeText(row.updatedAt, t)]
      if (row.kind === 'report') facts.unshift(t('row.report'))
      return h('li', null, h(Button, { style: S.row, onClick: () => tab.open(row.id) },
        h('strong', null, h(Name, { text: row.title })),
        h('span', { style: S.small }, facts.join(' · '), hasFolder && row.folder ? [' · ', h(Name, { key: 'folder', text: row.folder })] : null)))
    }

    /** This workspace first, then the newest; rows without data last (TB-5). */
    const sortRows = (rows) => [...rows].sort((a, b) => Number(b.here === true) - Number(a.here === true) || String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))

    function List({ t, tab, placeOf, state, status }) {
      const { list, filter } = state
      const isUnknown = list.items.some((row) => row.here === null)
      const isAll = isUnknown || filter === 'all'
      const rows = sortRows(isAll ? list.items : list.items.filter((row) => row.here === true))
      const choice = (value, text) => h(Button, { style: filter === value ? S.pressed : S.button, 'aria-pressed': filter === value, onClick: () => tab.setFilter(value) }, text)
      let body
      if (list.phase === 'loading') body = h(Message, { text: t('loading') })
      else if (list.phase === 'error') body = h(Message, { text: errorText(list.code, t), isError: true }, h(Button, { onClick: () => tab.retry() }, t('try-again')))
      else if (rows.length === 0) body = h(Message, { text: t(list.items.length === 0 ? 'list.empty' : 'list.empty-here') })
      else body = h('ul', { style: S.list, 'aria-label': t('list.label') }, rows.map((row) => h(Row, { key: row.id, t, tab, placeOf, state, row, hasFolder: isAll })))
      const isReady = list.phase === 'ready'
      return h(React.Fragment, null,
        h('h2', { ref: placeOf('heading'), tabIndex: -1, style: S.heading }, t('tab.title')),
        h(EngineNote, { t, status }),
        h(Notice, { t, tab, placeOf, notice: state.notice }),
        isReady && list.items.length > 0 && (isUnknown
          ? h(Small, null, t('list.unknown-folder'))
          : h('div', { style: S.wrap, role: 'group', 'aria-label': t('list.filter') }, choice('here', t('list.here')), choice('all', t('list.all', { count: list.items.length })))),
        isReady && list.maxBytes > 0 && list.totalBytes >= list.maxBytes * NEARLY_FULL && h(Message, { text: t('list.nearly-full'), isError: true }),
        body,
        isReady && list.maxBytes > 0 && h(Small, null, t('list.size', { used: bytesText(list.totalBytes, t), max: bytesText(list.maxBytes, t) })))
    }

    function Source({ t, tab, source }) {
      if (source === null || source.phase === 'loading') return h(Message, { text: t('loading') })
      if (source.phase === 'error') return h(Message, { text: errorText(source.code, t), isError: true }, h(Button, { onClick: () => tab.retrySource() }, t('try-again')))
      return h(React.Fragment, null,
        source.text.length > SOURCE_SHOWN && h(Small, null, t('source.cut')),
        h('pre', { style: S.source, tabIndex: 0, role: 'region', 'aria-label': t('source.label') }, shown(source.text, SOURCE_SHOWN)))
    }

    /** The page itself. Nothing but this frame ever runs it (TB-3, TB-4). */
    function Page({ t, tab, state, status, address }) {
      if (!state.isShown) return h(Message, { text: t('page.show-hint') }, h(Button, { onClick: () => tab.showPage() }, t('page.show')))
      return h(React.Fragment, null,
        h('iframe', { key: address, src: address, title: t('page.frame'), sandbox: 'allow-scripts', allow: '', referrerPolicy: 'no-referrer', style: S.frame }),
        h(Small, null, t('page.links')),
        status.openWays.length > 0 && h(Small, null, t('page.open-ways', { ways: status.openWays.map((way) => shown(way, 40)).join(', ') })))
    }

    /** TB-9: the first press says what a file lacks; later ones download at once. */
    function Download({ t, tab, placeOf, isNoteOpen, memory, address }) {
      const link = (text, ref) => h('a', { ref, style: S.button, href: address, download: '', onClick: () => { memory.isNoteSeen = true } }, text)
      if (isNoteOpen) {
        return h('div', { ref: placeOf('download-note'), tabIndex: -1, style: { ...S.warnBox, flexBasis: '100%' }, role: 'group', 'aria-label': t('download') },
          h('p', { style: S.text }, t('download.note')),
          h('div', { style: S.wrap }, link(t('download.go')), h(Button, { onClick: () => tab.setDownloadNote(false) }, t('cancel'))))
      }
      return memory.isNoteSeen ? link(t('download'), placeOf('download')) : h(Button, { place: placeOf('download'), onClick: () => tab.setDownloadNote(true) }, t('download'))
    }

    function Versions({ t, tab, placeOf, versions, version }) {
      const latest = versions.at(-1).n
      const nameOf = ({ n, createdAt, restoredFrom }) => t('version.option', { version: n, when: timeText(createdAt, t) })
        + (isVersionNumber(restoredFrom) ? t('version.by-user', { from: restoredFrom }) : '') + (n === latest ? t('version.latest') : '')
      return h(React.Fragment, null,
        h('label', { style: S.wrap }, t('version.label'),
          h('select', { ref: placeOf('version'), style: S.select, value: String(version), onChange: (event) => tab.setVersion(Number(event.target.value)) },
            [...versions].reverse().map((entry) => h('option', { key: entry.n, value: String(entry.n) }, nameOf(entry))))),
        version !== latest && h('div', { style: S.wrap, role: 'status' }, h('span', null, t('version.older', { version, latest })),
          h(Button, { onClick: () => tab.showLatest() }, t('version.show-latest'))))
    }

    function Detail({ t, tab, placeOf, state, status, memory }) {
      const { meta, selected, confirm } = state
      const isReady = meta.phase === 'ready'
      const row = state.list.items.find(({ id }) => id === selected.id)
      const title = isReady ? meta.value.title : row?.title ?? selected.id
      const top = [
        h('div', { key: 'back' }, h(Button, { onClick: () => tab.back() }, '← ', t('back'))),
        h('h2', { key: 'title', ref: placeOf('heading'), tabIndex: -1, style: S.heading }, h(Name, { text: title })),
        h('p', { key: 'line', style: S.small }, t('made-by-agent')),
      ]
      const confirmBox = confirm !== null && h(Confirm, { t, tab, placeOf, confirm, isBusy: state.isBusy })
      if (meta.phase === 'loading') return h(React.Fragment, null, top, h(Message, { text: t('loading') }))
      if (!isReady) {
        return h(React.Fragment, null, top, h(Notice, { t, tab, placeOf, notice: state.notice }),
          h(Message, { text: errorText(meta.code, t), isError: true },
            meta.code === 'damaged' && confirm === null && h(Button, { place: placeOf(`delete-${selected.id}`), onClick: () => tab.askDelete(selected.id, title) }, t('delete')),
            !['damaged', 'newer-format', 'not-found'].includes(meta.code) && h(Button, { onClick: () => tab.retryMeta() }, t('try-again'))),
          confirmBox)
      }
      const { versions } = meta.value
      const latest = latestOf(meta.value)
      const version = tab.versionShown()
      const isSource = state.view === 'source' || !status.pageAllowed
      const query = { id: selected.id, v: version }
      const choice = (value, text) => h(Button, { place: placeOf(`view-${value}`), style: state.view === value ? S.pressed : S.button, 'aria-pressed': state.view === value, onClick: () => tab.setView(value) }, text)
      return h(React.Fragment, null, top,
        !status.pageAllowed && h(Small, null, t('engine.short')),
        h(Versions, { t, tab, placeOf, versions, version }),
        h('div', { style: S.wrap },
          status.pageAllowed && h('span', { style: S.wrap, role: 'group', 'aria-label': t('view.label') }, choice('page', t('view.page')), choice('source', t('view.source'))),
          status.pageAllowed && h('a', { style: S.button, href: addressOf('page', query), target: '_blank', rel: 'noopener noreferrer' }, t('page.new-tab')),
          h(Download, { t, tab, placeOf, isNoteOpen: state.isDownloadNoteOpen, memory, address: addressOf('download', query) }),
          version !== latest && h(Button, { place: placeOf(`restore-${selected.id}`), onClick: () => tab.askRestore() }, t('restore')),
          h(Button, { place: placeOf(`delete-${selected.id}`), onClick: () => tab.askDelete(selected.id, title, latest) }, t('delete'))),
        confirm !== null && h(React.Fragment, { key: `${confirm.kind}-${confirm.version}` }, confirmBox),
        h(Notice, { t, tab, placeOf, notice: state.notice }),
        isSource ? h(Source, { t, tab, source: state.source }) : h(Page, { t, tab, state, status, address: addressOf('page', query) }))
    }

    /** The part is not on: why, and what the host noted when it started. */
    function PartMessage({ t, tab, status }) {
      const { part, isSwitchedOff, warnings } = status
      return h(React.Fragment, null,
        h(Message, { text: t(part === 'off' && !isSwitchedOff ? 'part.refused' : `part.${part}`), isError: part !== 'off' || !isSwitchedOff }, h(Button, { onClick: () => tab.retryStatus() }, t('check-again'))),
        warnings.length > 0 && h('div', { style: S.box }, h(Small, null, t('part.notes')), warnings.map((warning, index) => h('p', { key: index, style: S.text, lang: 'en' }, shown(warning, MESSAGE_SHOWN)))))
    }

    /**
     * The body of the tab. DSH takes it away while the tab is hidden; what was chosen
     * stays in `tabs`, by the signal that DSH gives each open tab.
     */
    function TabBody({ t, sessionId, useSession, useTabInfo, shared }) {
      const { status, tabs, memory, visible } = shared
      const { visible: isVisible, navigation, signal } = useTabInfo().tab
      const isRunning = useSession((session) => session.running) === true
      if (!tabs.has(signal)) tabs.set(signal, createTab({ sessionId, status }))
      const tab = tabs.get(signal)
      const state = useStore(tab)
      const statusState = useStore(status)
      const isOn = statusState.part === 'on'
      const placeOf = useFocusPlaces(tab, state.focusNumber)
      const [isAwake, setAwake] = React.useState(document.visibilityState !== 'hidden')

      React.useEffect(() => {
        const onVisibility = () => setAwake(document.visibilityState !== 'hidden')
        document.addEventListener('visibilitychange', onVisibility)
        return () => document.removeEventListener('visibilitychange', onVisibility)
      }, [])
      React.useEffect(() => {
        tab.setOnScreen(isVisible)
        return () => tab.setOnScreen(false)
      }, [tab, isVisible])
      React.useEffect(() => { if (isOn) tab.setActivity({ isVisible, isAwake, isRunning }) }, [tab, isOn, isVisible, isAwake, isRunning])
      React.useEffect(() => () => tab.setActivity({ isVisible: false, isRunning: false }), [tab])
      React.useEffect(() => { if (isOn) tab.navigate(navigation) }, [tab, isOn, navigation])
      React.useEffect(() => {
        if (!isVisible) return undefined
        const onFocus = () => tab.refresh()
        visible.add(tab)
        window.addEventListener('focus', onFocus)
        return () => {
          visible.delete(tab)
          window.removeEventListener('focus', onFocus)
        }
      }, [tab, isVisible])

      let body
      if (statusState.phase === 'loading') body = h(Message, { text: t('loading') })
      else if (statusState.phase === 'error') body = h(Message, { text: errorText(statusState.code, t), isError: true }, h(Button, { onClick: () => tab.retryStatus() }, t('try-again')))
      else if (!isOn) body = h(PartMessage, { t, tab, status: statusState })
      else if (state.selected === null) body = h(List, { key: 'list', t, tab, placeOf, state, status: statusState })
      else body = h(Detail, { key: state.selected.id, t, tab, placeOf, state, status: statusState, memory })
      return h('div', { ref: placeOf('tab'), tabIndex: -1, style: S.tab }, body)
    }

    // ---- card ----

    /**
     * The object that the tool gives for the card (store-and-tool.md, TL-11).
     * @param {unknown} meta - it is saved with the Session, so its shape is checked.
     * @returns {object|undefined} nothing for another shape.
     */
    function readCard(meta) {
      if (!isObject(meta)) return undefined
      if (meta.ok === false) return typeof meta.message === 'string' ? { ok: false, message: meta.message } : undefined
      const { action, id, version, title } = meta
      const isPlain = meta.ok === true && CARD_ACTIONS.includes(action)
        && (id === undefined || isId(id)) && (version === undefined || isVersionNumber(version)) && (title === undefined || typeof title === 'string')
      if (!isPlain || (action !== 'list' && id === undefined)) return undefined
      return { ok: true, action, id, version, title }
    }

    /** What DSH itself says about a call that failed. */
    const textOf = (content) => (Array.isArray(content) ? content : []).map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).filter(Boolean).join('\n')

    function Card({ t, phase, block, inspect, onResult, onOpen }) {
      const isDone = phase === 'result'
      const wasRunning = React.useRef(!isDone)
      React.useEffect(() => {
        // Only a call that ended in front of the user, not every old card of the chat.
        if (isDone && wasRunning.current) onResult()
        wasRunning.current = !isDone
      }, [isDone])
      const card = isDone ? readCard(block.meta) : undefined
      let head = t('card.other')
      let detail = null
      if (!isDone) head = t('card.working')
      else if (card?.ok === true) {
        head = t(`card.${card.action}`)
        detail = [card.title !== undefined && h(Name, { key: 'title', text: card.title }), card.version !== undefined && ` · ${t('row.version', { version: card.version })}`]
      } else if (card !== undefined || block.isError === true) {
        head = t('card.failed')
        detail = shown(card?.message ?? (textOf(block.content) || t('card.no-details')), MESSAGE_SHOWN)
      } else detail = t('card.no-details')
      return h('div', { style: S.card, role: 'group', 'aria-label': t('tab.title') },
        h('div', { style: S.cardText }, h('strong', null, head), detail !== null && h('div', { style: S.small }, detail)),
        card?.ok === true && card.id !== undefined && h(Button, { onClick: () => onOpen(card) }, t('card.open')),
        typeof inspect === 'function' && h(Button, { onClick: () => inspect() }, t('card.inspect')))
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, pt }), 'artifacts: locale')
        const t = ctx.locale.bind(NS)
        let isLoaded = true
        ctx.effect(() => () => { isLoaded = false }, 'artifacts: end')

        const visible = new Set()
        const onResult = () => { for (const tab of visible) tab.refresh() }
        const onOpen = ({ id, version }) => {
          try {
            ctx.sidebarRight.openTab(KIND, { params: { id, ...(version !== undefined && { version }) } })
          } catch {
            // No Session is on the screen; the card is only there with one, so this passes.
          }
        }
        let hasCard = false
        /** TB-1: no card before the host says that the tool is ours. */
        const registerCard = (state) => {
          if (!isLoaded || hasCard || state.part !== 'on') return
          hasCard = true
          ctx.slots.inject('tool.call.toolview', () => {
            try {
              return ctx.slots.register({ name: 'tool.call.toolview', key: TOOL, locale: NS }, (props) => h(Card, { ...props, onResult, onOpen }))
            } catch {
              // Another plugin shows this tool already. Its card stays.
              return () => {}
            }
          })
        }
        const status = createStatus(registerCard)
        const shared = { status, visible, tabs: new WeakMap(), memory: { isNoteSeen: false } }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TYPE_ID,
          kind: KIND,
          title: () => t('tab.title'),
          guide: [{ id: 'artifacts', order: 20, title: () => t('tab.title'), description: () => t('guide.description') }],
        }), 'artifacts: tab type')
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: TYPE_ID, locale: NS },
          (props) => h(TabBody, { ...props, shared }),
        ))
        status.load()
      },
    }
  },
})
