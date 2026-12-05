/**
 * Talker Voice — кнопка микрофона в строке инструментов композера.
 *
 * Запись идёт в локальном сервисе (Python + sounddevice + GigaAM-v4 ONNX),
 * здесь кнопка, таймер, WebSocket, вставка текста через штатный InputActions
 * и маленький диалог «добавить слово в словарь».
 *
 *    клик                 — начать / остановить диктовку
 *    правый клик (слово выделено) — добавить выделенное слово в словарь
 */
window.__ModuleLoader__.load({
  id: '@local/talker-voice',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PORT = 8770
    const SILENCE_MS = 8000      // столько тишины в эфире — считаем, что связь потеряна

    function notify(actions, level, text) {
      try {
        if (actions && actions.notify) actions.notify(level, text)
        else if (typeof console !== 'undefined') console.warn('[talker-voice] ' + text)
      } catch {
        // уведомление не критично
      }
    }

    function clock(seconds) {
      const total = Math.max(0, Math.floor(seconds))
      const mm = String(Math.floor(total / 60)).padStart(2, '0')
      const ss = String(total % 60).padStart(2, '0')
      return mm + ':' + ss
    }

    function selectedText() {
      try {
        return (window.getSelection() || '').toString().trim()
      } catch {
        return ''
      }
    }

    /** Элемент, у которого сейчас каретка: сначала выделение, потом активный элемент, потом редактор. */
    function caretElement() {
      try {
        const selection = window.getSelection()
        if (selection && selection.rangeCount > 0) {
          const range = selection.getRangeAt(0)
          let node = range.endContainer
          if (node && node.nodeType === 3) node = node.parentElement
          if (node && node.nodeType === 1) return node
        }
      } catch {
        // выделение недоступно — падаем на активный элемент
      }
      let element = document.activeElement
      if (!element || element === document.body) {
        element = document.querySelector('[contenteditable="true"], textarea')
      }
      return element || null
    }

    /** Программная вставка не двигает редактор — просим каретку показаться и опускаем контейнеры. */
    function scrollEditorToCaret() {
      const element = caretElement()
      if (!element) return false
      try {
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      } catch {
        // не критично
      }
      let node = element
      for (let depth = 0; depth < 12 && node; depth += 1) {
        if (node.scrollHeight - node.clientHeight > 4) {
          node.scrollTop = node.scrollHeight
          break
        }
        node = node.parentElement
      }
      try {
        const doc = document.scrollingElement
        if (doc && doc.scrollHeight - doc.clientHeight > 4) {
          doc.scrollTop = doc.scrollHeight
        }
      } catch {
        // документ не прокручивается
      }
      return true
    }

    function scheduleScroll() {
      try {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => setTimeout(scrollEditorToCaret, 0))
        } else {
          setTimeout(scrollEditorToCaret, 30)
        }
      } catch {
        // прокрутка не критична
      }
    }

    function MicIcon(props) {
      const color = props.color || '#767676'
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 16,
          height: 16,
          'aria-hidden': true,
          style: { display: 'block', pointerEvents: 'none' },
        },
        h('path', {
          d: 'M8 1.6a2.4 2.4 0 0 1 2.4 2.4v3.2a2.4 2.4 0 1 1-4.8 0V4A2.4 2.4 0 0 1 8 1.6Z',
          fill: color,
        }),
        h('path', {
          d: 'M3.6 7.2v.6a4.4 4.4 0 0 0 8.8 0v-.6',
          fill: 'none',
          stroke: color,
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M8 12.4v2M5.6 14.4h4.8',
          fill: 'none',
          stroke: color,
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        }),
      )
    }

    function MicButton(props) {
      const actions = props.inputActions
      const draft = typeof props.useInput === 'function'
        ? props.useInput(state => state.draft)
        : ''
      // 'sending' — сообщение уходит в чат; это единственный честный признак отправки
      const inputPhase = typeof props.useInput === 'function'
        ? props.useInput(state => state.phase)
        : 'plain'
      const [recording, setRecording] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [elapsed, setElapsed] = React.useState(0)
      const [phase, setPhase] = React.useState('idle')   // idle | warming | live
      const [dictOpen, setDictOpen] = React.useState(false)
      const [dictWrong, setDictWrong] = React.useState('')
      const [dictRight, setDictRight] = React.useState('')
      const [dictBusy, setDictBusy] = React.useState(false)
      const socketRef = React.useRef(null)
      const baseRef = React.useRef('')
      const textRef = React.useRef('')
      const lastMsgRef = React.useRef(0)
      const closingRef = React.useRef(false)
      const startedAtRef = React.useRef(0)
      const boxRef = React.useRef(null)
      const lastSelectionRef = React.useRef({ text: '', at: 0 })
      const lastOpenAtRef = React.useRef(0)
      const openRef = React.useRef(null)
      const stopRef = React.useRef(null)
      const startRef = React.useRef(null)
      const submittedRef = React.useRef(false)   // сообщение отправлено во время записи
      const stopIntentRef = React.useRef(false)  // остановку уже начали сами
      const submitAfterStopRef = React.useRef(false)  // Enter: остановиться и сразу отправить
      const lastSpaceAtRef = React.useRef(0)          // двойной Space — повторный запуск
      const awaitingResetRef = React.useRef(false)    // ждём подтверждения сброса от сервиса
      const dictationRef = React.useRef(false)   // в поле есть текст, вставленный диктовкой
      const dictOpenRef = React.useRef(false)
      const recordingRef = React.useRef(false)
      const draftRef = React.useRef('')

      // Браузер может сбросить выделение к моменту правого клика — запоминаем его заранее
      React.useEffect(() => {
        const remember = () => {
          const text = selectedText()
          if (text) lastSelectionRef.current = { text, at: Date.now() }
        }
        document.addEventListener('selectionchange', remember)
        document.addEventListener('mouseup', remember, true)
        return () => {
          document.removeEventListener('selectionchange', remember)
          document.removeEventListener('mouseup', remember, true)
        }
      }, [])

      // Правый клик по нашему блоку слушаем на window в capture-фазе: так мы срабатываем
      // раньше собственного меню DSH, которое иначе съедает событие и диалог не открывается.
      React.useEffect(() => {
        const handler = event => {
          const box = boxRef.current
          if (!box || !box.contains(event.target)) return
          event.preventDefault()
          event.stopPropagation()
          const now = Date.now()
          if (now - lastOpenAtRef.current < 300) return
          lastOpenAtRef.current = now
          if (openRef.current) openRef.current(event)
        }
        window.addEventListener('contextmenu', handler, true)
        return () => window.removeEventListener('contextmenu', handler, true)
      }, [])
      const [mics, setMics] = React.useState([])
      const [micId, setMicId] = React.useState(null)
      const [micInfo, setMicInfo] = React.useState({ currentName: '', storedName: '' })

      React.useEffect(() => () => {
        closingRef.current = true
        try {
          if (socketRef.current) socketRef.current.close()
        } catch {
          // соединение уже закрыто
        }
      }, [])

      // секундомер диктовки
      React.useEffect(() => {
        if (!recording) return undefined
        const timer = setInterval(() => {
          setElapsed((Date.now() - startedAtRef.current) / 1000)
        }, 500)
        return () => clearInterval(timer)
      }, [recording])

      // сторож: сервис замолчал посреди диктовки
      React.useEffect(() => {
        if (!recording) return undefined
        const timer = setInterval(() => {
          if (Date.now() - lastMsgRef.current > SILENCE_MS) {
            notify(actions, 'error', 'связь с сервисом распознавания потерялась — начинайте заново')
            try {
              if (socketRef.current) socketRef.current.close()
            } catch {
              // уже закрыт
            }
          }
        }, 2000)
        return () => clearInterval(timer)
      }, [recording, actions])

      // список микрофонов и выбор устройства
      const applyDevices = d => {
        setMics(Array.isArray(d.devices) ? d.devices : [])
        setMicId(d.current != null ? d.current : null)
        setMicInfo({
          currentName: d.current_name || '',
          storedName: d.stored_name || '',
        })
      }

      // Сервис может подниматься дольше интерфейса — пробуем несколько раз,
      // иначе список устройств остаётся пустым и выпадающий выбор пропадает.
      React.useEffect(() => {
        let alive = true
        let attempts = 0
        const attempt = () => {
          if (!alive) return
          fetch('http://127.0.0.1:' + PORT + '/devices')
            .then(r => r.json())
            .then(d => {
              if (!alive) return
              applyDevices(d)
              const empty = !Array.isArray(d.devices) || d.devices.length === 0
              if (empty && attempts < 12) {
                attempts += 1
                setTimeout(attempt, 800)
              }
            })
            .catch(() => {
              if (!alive) return
              if (attempts < 12) {
                attempts += 1
                setTimeout(attempt, 800)
              }
            })
        }
        attempt()
        return () => { alive = false }
      }, [])

      const refreshMics = () => {
        fetch('http://127.0.0.1:' + PORT + '/devices')
          .then(r => r.json())
          .then(applyDevices)
          .catch(() => {})
      }

      const chooseMic = value => {
        const id = Number(value)
        const item = mics.find(entry => String(entry.index) === String(value))
        const name = item ? item.name : ''
        setMicId(id)
        setMicInfo(prev => ({ ...prev, storedName: name, currentName: name }))
        fetch('http://127.0.0.1:' + PORT + '/mic', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device: id, name }),
        }).catch(() => {})
      }

      // Цвета устройств: смена микрофона силами Windows сразу видна в списке
      // Цвет и метка устройства: фон в списке браузер перекрывает подсветкой,
      // поэтому цвет дублируется кружочком в тексте — его видно всегда.
      const MIC_KNOWN = [
        { test: t => t.includes('realtek'),
          bg: '#b9d4ff', fg: '#0b2f5c', border: '#5b8fd6', mark: '🔵' },      // голубой
        { test: t => ['цифров', 'digital', 'spdif', 'cx31993', 'hifi', 'dac']
            .some(key => t.includes(key)),
          bg: '#a6e8a6', fg: '#0f4d12', border: '#3fa03f', mark: '🟢' },      // зелёный
        { test: t => t.includes('usb'),
          bg: '#ffc2dc', fg: '#6b1238', border: '#e06a9e', mark: '🩷' },      // розовый
      ]
      const MIC_EXTRA = [
        { bg: '#e3d9ff', fg: '#3b2a6b', border: '#a48be0', mark: '🟣' },      // лавандовый
        { bg: '#ffe0b3', fg: '#5a3a08', border: '#e0a95b', mark: '🟠' },      // персиковый
        { bg: '#fff4b3', fg: '#5a4a08', border: '#d6c454', mark: '🟡' },      // лимонный
        { bg: '#ffd6c9', fg: '#6b2410', border: '#e0917e', mark: '🔴' },      // коралловый
        { bg: '#f0e6d2', fg: '#4a3a20', border: '#c9b48c', mark: '🟤' },      // песочный
        { bg: '#e6e6e6', fg: '#333333', border: '#bdbdbd', mark: '⚫' },      // серый
      ]
      const MIC_NEUTRAL = { bg: '#f4f4f2', fg: '#3c3c3c', border: '#dcdcd8', mark: '⚪' }

      /** Подпись устройства без слова «Микрофон» и лишних скобок: «Микрофон (USB Audio Device)» → «USB Audio Device». */
      const micLabel = name => {
        let text = String(name || '').trim()
        const inside = text.match(/^[^(]*\((.+)\)\s*$/)
        if (inside) text = inside[1]
        text = text.replace(/^(микрофон|microphone|mic)\s+/i, '').trim()
        return text || String(name || '').trim()
      }

      /** Цвета всех устройств: известные фиксированы, остальным — свободные из палитры. */
      const micColors = devices => {
        const map = new Map()
        const used = new Set()
        let extra = 0
        for (const item of devices) {
          const name = String(item.name || '').toLowerCase()
          const known = MIC_KNOWN.find(rule => rule.test(name))
          let color
          if (known) {
            color = known
          } else {
            while (extra < MIC_EXTRA.length && used.has(MIC_EXTRA[extra].bg)) extra += 1
            color = MIC_EXTRA[extra % MIC_EXTRA.length]
            extra += 1
          }
          used.add(color.bg)
          map.set(String(item.index), color)
        }
        return map
      }

      const fullText = text => {
        const base = baseRef.current
        return base ? (text ? base + ' ' + text : base) : text
      }

      const replaceDraft = text => {
        if (!actions) return
        try {
          actions.setDraft(fullText(text))
          if (actions.focus) actions.focus()
          scheduleScroll()
        } catch (error) {
          notify(actions, 'error', 'не удалось вставить текст: ' + error)
        }
      }

      const writeText = next => {
        const previous = textRef.current
        textRef.current = next
        if (next) dictationRef.current = true
        if (!actions) return
        if (previous && next.startsWith(previous)) {
          const delta = next.slice(previous.length)
          if (!delta) return
          try {
            const span = actions.captureInsertion()
            if (actions.insertText(delta, span)) {
              if (actions.focus) actions.focus()
              scheduleScroll()
              return
            }
          } catch {
            // падать нельзя — уходим в замену целиком
          }
        }
        replaceDraft(next)
      }

      const finish = () => {
        const socket = socketRef.current
        socketRef.current = null
        closingRef.current = true
        try {
          if (socket) socket.close()
        } catch {
          // уже закрыт
        }
        setRecording(false)
        setBusy(false)
        setPhase('idle')
      }

      const start = () => {
        if (busy || recording) return
        setBusy(true)
        submittedRef.current = false
        stopIntentRef.current = false
        submitAfterStopRef.current = false
        lastSpaceAtRef.current = 0
        awaitingResetRef.current = false
        closingRef.current = false
        baseRef.current = (draft || '').trimEnd()
        textRef.current = ''
        startedAtRef.current = Date.now()
        lastMsgRef.current = Date.now()
        setElapsed(0)
        let socket
        try {
          socket = new WebSocket('ws://127.0.0.1:' + PORT + '/stream')
        } catch (error) {
          setBusy(false)
          notify(actions, 'error', 'не удалось подключиться к сервису распознавания')
          return
        }
        socketRef.current = socket
        socket.onopen = () => {
          try {
            socket.send(JSON.stringify({ cmd: 'start' }))
            setRecording(true)
            setBusy(false)
          } catch {
            finish()
          }
        }
        socket.onerror = () => {
          notify(actions, 'error', 'сервис распознавания не отвечает (запущен ли плагин?)')
          finish()
        }
        socket.onclose = () => {
          const unexpected = !closingRef.current && socketRef.current !== null
          socketRef.current = null
          setRecording(false)
          setBusy(false)
          if (unexpected) {
            notify(actions, 'error', 'связь с сервисом распознавания прервалась')
          }
        }
        socket.onmessage = event => {
          lastMsgRef.current = Date.now()
          let message
          try {
            message = JSON.parse(event.data)
          } catch {
            return
          }
          if (submittedRef.current && message.type !== 'final') return
          if (message.type === 'reset-done') {
            awaitingResetRef.current = false
            return
          }
          if (message.type === 'warming') {
            setPhase('warming')
          } else if (message.type === 'started') {
            setPhase('live')
          } else if (message.type === 'partial') {
            if (awaitingResetRef.current) return
            writeText(message.text || '')
          } else if (message.type === 'final') {
            if (!submittedRef.current) {
              const finalText = message.text || textRef.current
              if (finalText !== textRef.current) writeText(finalText)
            }
            const shouldSubmit = submitAfterStopRef.current
            submitAfterStopRef.current = false
            finish()
            if (shouldSubmit && !submittedRef.current && actions && actions.submit) {
              // экспресс-режим: текст уже в поле — отправляем без второго нажатия
              try {
                actions.submit()
              } catch (error) {
                notify(actions, 'error', 'не удалось отправить: ' + error)
              }
            }
          } else if (message.type === 'notice') {
            notify(actions, 'info', message.text || '')
          } else if (message.type === 'error') {
            notify(actions, 'error', message.text || 'ошибка распознавания')
          }
        }
      }

      const stop = () => {
        stopIntentRef.current = true
        const socket = socketRef.current
        try {
          if (socket) socket.send(JSON.stringify({ cmd: 'stop' }))
        } catch {
          finish()
        }
      }
      stopRef.current = stop
      startRef.current = start
      dictOpenRef.current = dictOpen
      recordingRef.current = recording
      draftRef.current = typeof draft === 'string' ? draft : ''

      // Сообщение отправлено (кнопкой в композере или Enter) — прекращаем слушать,
      // чтобы остаток распознавания не дописался в следующее сообщение.
      // Ручная правка и удаление текста диктовку НЕ останавливают.
      React.useEffect(() => {
        if (!recording || stopIntentRef.current) return
        if (inputPhase !== 'sending' && inputPhase !== 'submitting') return
        stopIntentRef.current = true
        submittedRef.current = true
        const socket = socketRef.current
        try {
          if (socket) socket.send(JSON.stringify({ cmd: 'cancel' }))
        } catch {
          finish()
        }
      }, [inputPhase, recording])

      // Enter во время записи — стоп без мыши. Повторный Enter отправит сообщение штатно.
      React.useEffect(() => {
        if (!recording) return undefined
        const onKeyDown = event => {
          if (event.key !== 'Enter') return
          if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
          event.preventDefault()
          event.stopPropagation()
          submitAfterStopRef.current = true      // экспресс: отправить сразу после остановки
          if (stopRef.current) stopRef.current()
          notify(actions, 'info', 'отправляю сообщение — диктовка остановлена')
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [recording, actions])

      // Space — диктовка без мыши. Останавливает всегда; запускает без модификатора
      // только на пустом поле и не из текстового input, чтобы пробел в тексте остался пробелом.
      React.useEffect(() => {
        const onKeyDown = event => {
          const isSpace = event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar'
          if (!isSpace) return
          if (dictOpenRef.current) return
          const box = boxRef.current
          if (box && box.contains(event.target)) return    // кнопка сама обработает нажатие
          const target = event.target
          if (target && target.closest && target.closest('button, a, [role="button"]')) return
          const active = document.activeElement
          const inTextInput = Boolean(active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA'))
          if (recordingRef.current) {
            if (event.shiftKey) return                      // Shift+Space не трогаем
            event.preventDefault()
            event.stopPropagation()
            if (stopRef.current) stopRef.current()
            notify(actions, 'info', 'диктовка остановлена — проверьте текст и нажмите Enter для отправки')
            return
          }
          const drafting = String(draftRef.current || '')
          if (event.ctrlKey || event.altKey) {
            event.preventDefault()
            event.stopPropagation()
            if (startRef.current) startRef.current()
            return
          }
          if (inTextInput) return                           // в чужих полях ввода пробел не отбираем

          if (drafting.trim() !== '') {
            // В поле есть текст (остановились и правим): обычный пробел печатается как есть,
            // а быстрый двойной пробел запускает диктовку заново — без мышки.
            const now = Date.now()
            if (now - lastSpaceAtRef.current < 350) {
              lastSpaceAtRef.current = 0
              event.preventDefault()
              event.stopPropagation()
              if (startRef.current) startRef.current()
              notify(actions, 'info', 'диктовка запущена двойным пробелом')
              return
            }
            lastSpaceAtRef.current = now
            return
          }

          event.preventDefault()
          event.stopPropagation()
          if (startRef.current) startRef.current()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [actions])

      // Escape — стереть надиктованное и начать заново, без выделения и Backspace
      React.useEffect(() => {
        const onKeyDown = event => {
          if (event.key !== 'Escape') return
          if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
          if (dictOpenRef.current) return          // открыт диалог словаря — он закроется сам
          const currentDraft = String(draftRef.current || '')
          if (recordingRef.current) {
            // На ходу: чистим поле и просим сервис начать распознавание с нуля.
            // Запись при этом НЕ останавливается.
            event.preventDefault()
            event.stopPropagation()
            const socket = socketRef.current
            awaitingResetRef.current = true
            try {
              if (socket) socket.send(JSON.stringify({ cmd: 'reset' }))
            } catch {
              awaitingResetRef.current = false
            }
            if (actions && actions.setDraft) actions.setDraft('')
            textRef.current = ''
            baseRef.current = ''
            dictationRef.current = false
            notify(actions, 'info', 'поле очищено — диктуйте заново')
            return
          }
          if (!dictationRef.current) return
          if (!currentDraft.trim()) {
            dictationRef.current = false
            return
          }
          event.preventDefault()
          event.stopPropagation()
          if (actions && actions.setDraft) actions.setDraft('')
          textRef.current = ''
          baseRef.current = ''
          dictationRef.current = false
          notify(actions, 'info', 'поле очищено')
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [actions])

      const warmRef = React.useRef(0)

      const warmOnHover = () => {
        if (recording || busy) return
        const now = Date.now()
        if (now - warmRef.current < 60000) return     // не чаще раза в минуту
        warmRef.current = now
        fetch('http://127.0.0.1:' + PORT + '/warm', { method: 'POST' }).catch(() => {})
      }

      const onClick = () => {
        if (recording) stop()
        else start()
      }

      const openDictionary = event => {
        event.preventDefault()
        event.stopPropagation()
        const remembered = lastSelectionRef.current
        const recent = remembered.text && Date.now() - remembered.at < 120000
        const picked = (selectedText() || (recent ? remembered.text : '')).trim()
        if (!picked) {
          notify(actions, 'info', 'выделите в поле ввода или в сообщении слово, которое модель поняла неверно')
          return
        }
        setDictWrong(picked)
        setDictRight('')
        setDictOpen(true)
      }

      openRef.current = openDictionary

      const closeDictionary = () => {
        setDictOpen(false)
        setDictBusy(false)
      }

      const saveDictionary = async () => {
        const wrong = dictWrong.trim()
        const right = dictRight.trim()
        if (!wrong || !right) {
          notify(actions, 'error', 'заполните правильное слово')
          return
        }
        setDictBusy(true)
        try {
          const response = await fetch('http://127.0.0.1:' + PORT + '/dictionary', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target: right, variants: [wrong] }),
          })
          const data = await response.json()
          if (data && data.ok) {
            notify(actions, 'info', 'в словарь добавлено: ' + data.line)
            closeDictionary()
          } else {
            notify(actions, 'error', (data && data.error) || 'не удалось добавить слово')
            setDictBusy(false)
          }
        } catch (error) {
          notify(actions, 'error', 'сервис словаря недоступен')
          setDictBusy(false)
        }
      }

      const warming = phase === 'warming'
      const live = phase === 'live'
      const accent = warming ? '#e0524f' : live ? '#2e8b75' : '#767676'
      const title = warming
        ? 'Модель прогревается — подождите, кнопка станет зелёной'
        : live
          ? 'Можно говорить: модель готова. Нажмите, чтобы остановить'
          : 'Голосовой ввод. Правый клик по кнопке при выделенном слове — добавить в словарь'

      const button = h(
        'button',
        {
          type: 'button',
          title,
          'aria-label': title,
          'aria-pressed': recording,
          onClick,
          onPointerEnter: warmOnHover,
          disabled: busy,
          style: {
            width: 28,
            height: 28,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 0,
            border: '1px solid ' + (warming ? '#e0524f' : live ? '#2e8b75' : 'transparent'),
            borderRadius: 8,
            background: warming ? 'rgba(224,82,79,.14)'
              : live ? 'rgba(46,139,117,.16)' : 'transparent',
            color: accent,
            cursor: busy ? 'progress' : 'pointer',
            opacity: busy ? 0.5 : 1,
            animation: warming ? 'tvPulse .9s ease-in-out infinite' : 'none',
            transition: 'background .15s, border-color .15s, color .15s',
          },
        },
        h(MicIcon, { color: accent }),
      )

      const timer = recording
        ? h('span', {
          key: 'timer',
          'aria-live': 'off',
          style: {
            font: '11px/1 "Cascadia Mono", Consolas, monospace',
            fontVariantNumeric: 'tabular-nums',
            color: accent,
            padding: '0 2px',
            userSelect: 'none',
          },
        }, clock(elapsed))
        : null

      const dialog = dictOpen
        ? h('div', {
          role: 'dialog',
          'aria-label': 'Добавить слово в словарь',
          style: {
            position: 'fixed',
            right: 16,
            bottom: 72,
            zIndex: 60,
            width: 300,
            padding: 12,
            borderRadius: 10,
            border: '1px solid #dcdcd8',
            background: '#ffffff',
            color: '#1c1c1c',
            boxShadow: '0 8px 24px rgba(0,0,0,.18)',
            font: '12px "Segoe UI", system-ui, sans-serif',
          },
        },
        h('div', { style: { fontWeight: 600, marginBottom: 8 } }, 'Добавить в словарь'),
        h('div', { style: { color: '#5c5c5c', marginBottom: 4 } },
          'Модель поняла: ', h('b', null, dictWrong)),
        h('input', {
          value: dictRight,
          autoFocus: true,
          placeholder: 'как писать правильно',
          onChange: event => setDictRight(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Enter') saveDictionary()
            if (event.key === 'Escape') closeDictionary()
          },
          style: {
            width: '100%',
            boxSizing: 'border-box',
            height: 30,
            marginBottom: 10,
            padding: '0 8px',
            borderRadius: 8,
            border: '1px solid #dcdcd8',
            background: '#fafafa',
            color: '#1c1c1c',
            font: '12px "Segoe UI", system-ui, sans-serif',
          },
        }),
        h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            onClick: closeDictionary,
            disabled: dictBusy,
            style: {
              height: 28, padding: '0 12px', borderRadius: 8, border: '1px solid #dcdcd8',
              background: '#f4f4f2', color: '#1c1c1c', cursor: 'pointer',
            },
          }, 'Отмена'),
          h('button', {
            type: 'button',
            onClick: saveDictionary,
            disabled: dictBusy,
            style: {
              height: 28, padding: '0 12px', borderRadius: 8, border: '1px solid #2e8b75',
              background: '#2e8b75', color: '#ffffff', cursor: 'pointer',
            },
          }, dictBusy ? 'Сохраняю…' : 'Добавить')),
        )
        : null

      const colorMap = micColors(mics)
      const selectedMic = mics.find(item => String(item.index) === String(micId))
      const selectedColor = colorMap.get(String(micId)) || MIC_NEUTRAL
      const windowsDefault = mics.find(item => item.default)
      const norm = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')
      // Windows назначила другой микрофон, чем выбран у нас — это надо видеть сразу
      const switched = Boolean(windowsDefault && String(windowsDefault.index) !== String(micId))
      // Сохранённый микрофон недоступен, работает запасной — тоже предупреждаем
      const fallback = Boolean(micInfo.storedName && micInfo.currentName &&
        norm(micInfo.storedName) !== norm(micInfo.currentName))
      const warn = switched || fallback
      const selectTitle = fallback
        ? 'Сохранённый микрофон «' + micInfo.storedName + '» сейчас недоступен, используется «' +
          micInfo.currentName + '». Выберите нужный в списке.'
        : switched
          ? 'Windows переключила микрофон на: ' + windowsDefault.name + '. Сейчас используется: ' +
            (selectedMic ? selectedMic.name : 'не выбран')
          : 'Микрофон TalkerBox STT (цвет и метка — какое устройство выбрано)'
            + (windowsDefault ? '. По умолчанию в Windows: ' + micLabel(windowsDefault.name) : '')
      const widestLabel = mics.reduce((longest, item) =>
        Math.max(longest, micLabel(item.name).length), 0)
      // метка-эмодзи + левый отступ + место под свою стрелку
      const selectWidth = Math.min(280, Math.max(84, Math.round(widestLabel * 6.1) + 40))
      const micSelect = mics.length > 1
        ? h('span', {
            style: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
          },
          h('select', {
            title: selectTitle,
            value: micId != null ? String(micId) : '',
            onChange: event => chooseMic(event.target.value),
            onFocus: refreshMics,
            disabled: recording,
            style: {
              height: 24, width: selectWidth, fontSize: 11, borderRadius: 6,
              appearance: 'none', WebkitAppearance: 'none', MozAppearance: 'none',
              padding: '0 14px 0 5px',
              border: warn ? '2px solid #e0a100' : '1px solid ' + selectedColor.border,
              background: selectedColor.bg,
              color: selectedColor.fg,
              fontWeight: 600,
              cursor: 'pointer',
            },
          }, mics.map(item => {
            const color = colorMap.get(String(item.index)) || MIC_NEUTRAL
            return h('option', {
              key: item.index,
              value: String(item.index),
              style: { background: color.bg, color: color.fg },
            }, color.mark + ' ' + micLabel(item.name))
          })),
          h('span', {
            'aria-hidden': true,
            style: {
              position: 'absolute', right: 3, top: 0, bottom: 0, width: 10,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              pointerEvents: 'none', color: selectedColor.fg, fontSize: 8, opacity: 0.7,
            },
          }, '▼'))
        : null

      const pulseStyle = h('style', { key: 'tv-pulse' },
        '@keyframes tvPulse{0%,100%{opacity:1;transform:scale(1)}'
        + '50%{opacity:.5;transform:scale(.9)}}')

      return h('span', {
        ref: boxRef,
        style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
        onPointerEnter: refreshMics,
      }, pulseStyle, micSelect, timer, button, dialog)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
          { name: 'conversation.input.right', id: 'talker-voice-mic', order: 5 },
          MicButton,
        ))
      },
    }
  },
})
